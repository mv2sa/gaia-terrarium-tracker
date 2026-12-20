const fs = require('fs');
const path = require('path');
const { bundleCss } = require('../../scripts/build-css');
const { chromium, expect, test } = require('./smoke-server-fixture');
const { expectPickerNameReachable } = require('./header-picker-geometry');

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

async function openHeader(page, { single = false, enclosures = ENCLOSURES } = {}) {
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
    if (url.pathname === '/api/terrariums') return json({ scope: 'real', default_terrarium: enclosures[0].id, terrariums: single ? enclosures.slice(0, 1) : enclosures, needs_setup: false });
    if (url.pathname === '/api/overview') return json({ scope: 'installation', items: [], next_cursor: null });
    if (url.pathname === '/api/config') return json({ temperatureUnit: 'c' });
    if (url.pathname === '/api/onboarding-checklist') return json({ summary: { status: 'complete' }, items: [] });
    if (url.pathname === '/api/caretaker-note') return json({ note: '' });
    return json({});
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#terrarium-logo-name')).toHaveText(enclosures[0].name);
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

async function pickerMetrics(page) {
  return page.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    const panel = document.querySelector('#terrarium-picker-panel');
    const scrollOwner = element => {
      const style = getComputedStyle(element);
      return { overflowX: style.overflowX, overflowY: style.overflowY,
        scrollTop: element.scrollTop, clientHeight: element.clientHeight, scrollHeight: element.scrollHeight };
    };
    return {
      panel: rect('#terrarium-picker-panel'),
      trigger: rect('#terrarium-picker-trigger'),
      header: rect('.app-header'),
      date: rect('#date-select'),
      headerPosition: getComputedStyle(document.querySelector('.app-header')).position,
      position: getComputedStyle(panel).position,
      reflow: document.querySelector('.app-header').classList.contains('picker-reflow'),
      gap: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--space-2')),
      width: window.innerWidth,
      height: window.innerHeight,
      scrollTop: window.scrollY,
      activeElement: document.activeElement?.id,
      historyLength: history.length,
      historyState: history.state,
      scrollRestoration: history.scrollRestoration,
      scrollingElement: document.scrollingElement.tagName,
      root: scrollOwner(document.documentElement),
      body: scrollOwner(document.body),
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
    };
  });
}

async function expectWholePickerWord(option) {
  const fragments = await option.locator('.terrarium-picker-option-name').evaluate(name => {
    const word = 'Conservatory', text = name.firstChild;
    const start = text.textContent.indexOf(word);
    const range = document.createRange();
    range.setStart(text, start); range.setEnd(text, start + word.length);
    return [...range.getClientRects()].map(rect => rect.toJSON());
  });
  expect(fragments, 'an ordinary long word stays intact instead of becoming tiny character columns').toHaveLength(1);
}

function expectPickerPlacement(geometry, label) {
  expect(geometry.panel.left, `${label}: panel stays inside left viewport edge`).toBeGreaterThanOrEqual(0);
  expect(geometry.panel.right, `${label}: panel stays inside right viewport edge`).toBeLessThanOrEqual(geometry.width);
  expect(geometry.overflow, `${label}: no page overflow`).toBe(false);
  expect(geometry.position).toBe('absolute');
  expect(geometry.panel.width, `${label}: menu border-box width matches its trigger`).toBeCloseTo(geometry.trigger.width, 1);
  expect(geometry.panel.left, `${label}: menu starts at the trigger's left edge`).toBeCloseTo(geometry.trigger.left, 1);
  expect(geometry.panel.right, `${label}: menu ends at the trigger's right edge`).toBeCloseTo(geometry.trigger.right, 1);
  expect(geometry.panel.top - geometry.trigger.bottom, `${label}: menu opens directly below its trigger`).toBeCloseTo(geometry.gap, 1);
  expect((geometry.panel.left + geometry.panel.right) / 2, `${label}: menu centers under the trigger`).toBeCloseTo((geometry.trigger.left + geometry.trigger.right) / 2, 1);
  expect(geometry.panel.bottom, `${label}: menu fits the visible viewport`).toBeLessThanOrEqual(geometry.height);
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

test('picker stays anchored to its trigger through sticky scroll, resize and enlarged text', async ({ page }, info) => {
  const errors = await openHeader(page);
  const trigger = page.locator('#terrarium-picker-trigger');
  const panel = page.locator('#terrarium-picker-panel');
  for (const { width, height, scale = 1 } of [
    { width: 320, height: 692 },
    { width: 390, height: 844 },
    { width: 1280, height: 900 },
    { width: 320, height: 692, scale: 2 },
    { width: 700, height: 320 },
    { width: 700, height: 320, scale: 2 }
  ]) {
    await page.setViewportSize({ width, height });
    await settleHeader(page, scale, true, LONG_NAME);
    await trigger.click();
    await expect(panel).toBeVisible();
    await page.screenshot({ path: info.outputPath(`picker-${width}x${height}-${scale * 100}.png`), animations: 'disabled' });
    const geometry = await pickerMetrics(page);
    expect(geometry.root.overflowX, 'the root retains horizontal containment').toBe('hidden');
    expect(geometry.body.overflowX, 'body clips horizontally without becoming a scroll container').toBe('clip');
    expect(geometry.body.overflowY, 'body must not capture the sticky header scrollport').toBe('visible');
    expect(geometry.scrollingElement).toBe('HTML');
    expect(geometry.panel.top - geometry.trigger.bottom, 'the picker opens beneath the name, including short landscape, not the date row').toBeCloseTo(geometry.gap, 1);
    expectPickerPlacement(geometry, `${width}x${height}, ${scale * 100}% text`);
    expect(geometry.headerPosition, 'constrained headers scroll while retaining the menu stacking context').toBe(height <= 500 ? 'relative' : 'sticky');
    expect(geometry.scrollTop, 'opening does not force document scrolling').toBe(0);
    await page.evaluate(sticky => {
      document.querySelector('main').style.minHeight = '2000px';
      window.scrollTo(0, sticky ? 320 : 20);
    }, geometry.headerPosition === 'sticky');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const scrolled = await pickerMetrics(page);
    await fs.promises.writeFile(info.outputPath(`picker-scroll-${width}x${height}-${scale * 100}.json`), JSON.stringify({ before: geometry, after: scrolled }, null, 2));
    expect(scrolled.scrollTop, 'exercise a real document scroll with the menu open').toBeGreaterThan(0);
    expect(scrolled.root.scrollTop, 'the document root owns the exercised scroll').toBe(scrolled.scrollTop);
    expect(scrolled.body.scrollTop, 'body must not become a competing scroll owner').toBe(0);
    expect(scrolled.header.top, 'sticky headers stay fixed; short headers and their menus scroll together').toBe(geometry.headerPosition === 'sticky' ? 0 : -scrolled.scrollTop);
    expect(scrolled.panel.top, 'the menu stays reachable during the exercised scroll').toBeGreaterThanOrEqual(0);
    expectPickerPlacement(scrolled, `${width}px ${geometry.headerPosition} header scroll`);
    await page.keyboard.press('Escape');
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await settleHeader(page, 1, true, UNBROKEN_NAME);
  await trigger.click();
  // Keep the menu open through real resizes/orientation changes and text-only reflow.
  for (const viewport of [VIEWPORTS[7], VIEWPORTS[0], VIEWPORTS[10], VIEWPORTS[1]]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(panel).toBeVisible();
    expectPickerPlacement(await pickerMetrics(page), `${viewport.width}x${viewport.height} open-menu resize`);
  }
  for (const viewport of [VIEWPORTS[10], VIEWPORTS[1]]) {
    await page.setViewportSize(viewport);
    for (const scale of [2, 1]) {
      await page.evaluate(scale => { document.documentElement.style.fontSize = `${scale * 100}%`; }, scale);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expectPickerPlacement(await pickerMetrics(page), `${viewport.width}px ${scale * 100}% open-menu text reflow`);
    }
  }
  await page.mouse.click(2, 2);
  await expect(panel).toBeHidden();
  expect(errors).toEqual([]);
});

test('horizontal containment restores sticky scrolling after the real lightbox releases its inline body lock', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = await openHeader(page);
  await settleHeader(page, 1, true, LONG_NAME);
  await page.evaluate(() => {
    document.querySelector('main').style.minHeight = '2000px';
    document.getElementById('terrarium-picker-trigger').focus();
    window.scrollTo(0, 320);
  });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(320);
  const before = await pickerMetrics(page);
  expect(before.header.top).toBe(0);
  expect(before.body).toMatchObject({ overflowX: 'clip', overflowY: 'visible', scrollTop: 0 });

  await page.evaluate(() => window.openImageLightbox('/assets/brand/gaia-compact.svg', 'Synthetic scroll-lock fixture'));
  await expect(page.locator('#lightbox')).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('position', 'fixed');
  await expect(page.locator('body')).toHaveCSS('top', '-320px');
  await expect(page.locator('body')).toHaveCSS('overflow-x', 'hidden');
  await expect(page.locator('body')).toHaveCSS('overflow-y', 'hidden');
  expect(await page.locator('body').evaluate(body => body.style.overflow)).toBe('hidden');
  await page.mouse.wheel(0, 200);
  const locked = await pickerMetrics(page);
  expect(locked.body.scrollTop).toBe(0);
  await expect(page.locator('body')).toHaveCSS('top', '-320px');

  await page.locator('#close-lightbox').click();
  await expect(page.locator('#lightbox')).toBeHidden();
  await expect.poll(() => page.evaluate(() => Boolean(history.state?.lightboxOpen))).toBe(false);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(320);
  expect(await page.locator('body').evaluate(body => body.style.overflow)).toBe('');
  const restored = await pickerMetrics(page);
  expect(restored.body).toMatchObject({ overflowX: 'clip', overflowY: 'visible', scrollTop: 0 });
  expect(restored.headerPosition).toBe('sticky');
  expect(restored.header.top).toBe(0);
  expect(restored.root.scrollTop).toBe(320);
  expect(restored.overflow).toBe(false);
  await page.locator('#terrarium-picker-trigger').click();
  const reopened = await pickerMetrics(page);
  expect(reopened.scrollTop, 'opening after unlock preserves the restored document scroll').toBe(320);
  expect(reopened.panel.top).toBeGreaterThanOrEqual(0);
  expectPickerPlacement(reopened, 'picker after lightbox unlock');
  expect(errors).toEqual([]);
});

test('real lightbox preserves content-image scroll and focus across close and native Back/Forward', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const imageUrl = '/synthetic-lightbox-landscape.svg';
  const caption = 'Synthetic landscape · scroll restoration fixture';
  await page.route(`**${imageUrl}`, route => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="#183f36"/><circle cx="480" cy="90" r="44" fill="#dbc887"/><path d="M0 400V260L160 120 360 400M200 400 430 170 640 350V400" fill="#658864"/></svg>' }));
  const errors = await openHeader(page);
  await settleHeader(page, 1, true, LONG_NAME);
  await expect(page.locator('#tab-overview')).toHaveAttribute('data-bound', 'true');
  await page.evaluate(async ({ imageUrl, caption }) => {
    const { mediaMarkup } = await import(new URL('/app/features/evidence/media.js', window.location.origin).href);
    const fixture = document.createElement('section');
    fixture.style.width = '240px';
    fixture.innerHTML = mediaMarkup({ thumbnail_url: imageUrl, original_url: imageUrl }, caption, 'Synthetic landscape');
    fixture.querySelector('button').id = 'synthetic-content-image';
    document.getElementById('tab-overview').prepend(fixture);
    document.querySelector('main').style.minHeight = '2000px';
    window.scrollTo(0, 320);
  }, { imageUrl, caption });
  const opener = page.locator('#synthetic-content-image');
  const image = page.locator('#lightbox-img');
  const modal = page.locator('#lightbox');
  const close = page.locator('#close-lightbox');
  await expect(opener).toBeInViewport({ ratio: 1 });
  await expect(opener.locator('img')).toHaveJSProperty('naturalWidth', 640);
  const before = await pickerMetrics(page);
  expect(before.scrollTop).toBe(320);
  expect(before.scrollRestoration).toBe('auto');
  const snapshots = [{ phase: 'before', ...before }];

  await opener.click();
  await expect(modal).toBeVisible();
  await expect(image).toBeVisible();
  await expect(image).toHaveAttribute('src', imageUrl);
  await expect(close).toBeFocused();
  const firstOpen = await pickerMetrics(page);
  expect(firstOpen.historyLength).toBe(before.historyLength + 1);
  expect(firstOpen.historyState).toMatchObject({ lightboxOpen: true, lightboxUrl: imageUrl, lightboxCaption: caption });
  snapshots.push({ phase: 'first-open', ...firstOpen });
  await close.click();
  await expect(modal).toBeHidden();
  await expect.poll(() => page.evaluate(() => Boolean(history.state?.lightboxOpen))).toBe(false);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(320);
  await expect(opener).toBeFocused();
  expect(await image.getAttribute('src')).toBeNull();
  snapshots.push({ phase: 'close-button', ...await pickerMetrics(page) });

  await opener.click();
  await expect(image).toBeVisible();
  const reopened = await pickerMetrics(page);
  expect(reopened.historyLength).toBe(firstOpen.historyLength);
  await page.goBack();
  await expect(modal).toBeHidden();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(320);
  await expect(opener).toBeFocused();
  expect(await image.getAttribute('src')).toBeNull();
  snapshots.push({ phase: 'native-back', ...await pickerMetrics(page) });

  await page.goForward();
  await expect(modal).toBeVisible();
  await expect(image).toBeVisible();
  await expect(image).toHaveAttribute('src', imageUrl);
  await expect(close).toBeFocused();
  const forwarded = await pickerMetrics(page);
  expect(forwarded.historyLength, 'Forward reuses its native entry instead of pushing another').toBe(firstOpen.historyLength);
  expect(forwarded.historyState).toEqual(reopened.historyState);
  snapshots.push({ phase: 'native-forward', ...forwarded });
  await close.click();
  await expect(modal).toBeHidden();
  await expect.poll(() => page.evaluate(() => Boolean(history.state?.lightboxOpen))).toBe(false);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(320);
  await expect(opener).toBeFocused();
  expect(await image.getAttribute('src')).toBeNull();
  const restored = await pickerMetrics(page);
  expect(restored.body).toMatchObject({ overflowX: 'clip', overflowY: 'visible', scrollTop: 0 });
  expect(restored.scrollRestoration).toBe('auto');
  snapshots.push({ phase: 'close-after-forward', ...restored });
  await fs.promises.writeFile(info.outputPath('lightbox-navigation.json'), JSON.stringify(snapshots, null, 2));
  await page.screenshot({ path: info.outputPath('content-image-restored.png'), animations: 'disabled' });
  expect(errors).toEqual([]);
});

test('mobile and landscape picker menus start before the date row at both text scales', async ({ page }) => {
  const errors = await openHeader(page);
  for (const { width, height, scale = 1 } of [
    { width: 320, height: 692 },
    { width: 390, height: 844 },
    { width: 320, height: 692, scale: 2 },
    { width: 700, height: 320 },
    { width: 700, height: 320, scale: 2 }
  ]) {
    await page.setViewportSize({ width, height });
    await settleHeader(page, scale, true, LONG_NAME);
    await page.locator('#terrarium-picker-trigger').click();
    await expect(page.locator('#terrarium-picker-panel')).toBeVisible();
    const geometry = await pickerMetrics(page);
    expect(geometry.panel.top, `${width}x${height}, ${scale * 100}% text: menu starts before the date row`).toBeLessThan(geometry.date.top);
    await page.keyboard.press('Escape');
  }
  expect(errors).toEqual([]);
});

for (const shortName of ['Meadow', 'I']) test(`short-name ${shortName} CTA width stays exact with wrapped long options, hidden dates and enlarged text`, async ({ page }, info) => {
  const errors = await openHeader(page, { enclosures: [...ENCLOSURES, { ...ENCLOSURES[1], id: 'header-minimal-name', name: 'I' }] });
  const trigger = page.locator('#terrarium-picker-trigger');
  const panel = page.locator('#terrarium-picker-panel');
  await trigger.click();
  await page.keyboard.press(shortName === 'I' ? 'End' : 'ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.locator('#terrarium-logo-name')).toHaveText(shortName);
  for (const viewport of [VIEWPORTS[1], VIEWPORTS[7], VIEWPORTS[10]]) {
    await page.setViewportSize(viewport);
    for (const scale of [1, 2]) {
      for (const date of [false, true]) {
        await settleHeader(page, scale, date);
        await trigger.click();
        await page.keyboard.press('Home');
        expectPickerPlacement(await pickerMetrics(page), `${viewport.width}px ${shortName}, ${scale * 100}% text, date=${date}`);
        expect(await page.evaluate(() => scrollY), 'opening a narrow menu never forces document scrolling').toBe(0);
        if (scale === 1 && date) await page.screenshot({ path: info.outputPath(`picker-short-${shortName}-${viewport.width}x${viewport.height}.png`), animations: 'disabled' });
        const target = await panel.getByRole('option').first().boundingBox();
        expect(target.width, 'matching a very short CTA still preserves a 44px option target').toBeGreaterThanOrEqual(44);
        expect(target.height).toBeGreaterThanOrEqual(44);
        await expectWholePickerWord(panel.getByRole('option').first());
        const reachable = await expectPickerNameReachable(page, panel.getByRole('option').first(), true);
        expect(reachable.text, 'the entire long sibling name remains readable at the short CTA width').toBe(LONG_NAME);
        await page.keyboard.press('Escape');
        await expect(trigger).toBeFocused();
      }
    }
  }
  expect(errors).toEqual([]);
});

test.describe('native scrollbar picker targets', () => {
  test('classic gutter leaves readable names and 44px targets at both text scales', async ({ smokeServer }, info) => {
    const browser = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'], args: ['--disable-dev-shm-usage', '--disable-gpu'] });
    try {
      const page = await browser.newPage({ baseURL: smokeServer.baseURL });
      const enclosures = Array.from({ length: 24 }, (_, index) => ({ ...ENCLOSURES[0],
        id: index ? `native-picker-${index}` : ENCLOSURES[0].id, name: index ? `${LONG_NAME} ${index}` : LONG_NAME }));
      enclosures.push({ ...ENCLOSURES[1], id: 'native-short-name', name: 'I' });
      const errors = await openHeader(page, { enclosures });
      // Explicit native WebKit styling makes a space-consuming scrollbar reproducible on Linux.
      // The measured gutter below must be positive; a nominal CSS setting alone is not evidence.
      await page.addStyleTag({ content: '#terrarium-picker-panel{scrollbar-gutter:stable}#terrarium-picker-panel::-webkit-scrollbar{width:15px}' });
      const trigger = page.locator('#terrarium-picker-trigger'), panel = page.locator('#terrarium-picker-panel');
      await trigger.click(); await page.keyboard.press('End'); await page.keyboard.press('Enter');
      for (const viewport of [VIEWPORTS[0], VIEWPORTS[1], VIEWPORTS[7], VIEWPORTS[10]]) {
        await page.setViewportSize(viewport);
        for (const scale of [1, 2]) {
          await settleHeader(page, scale, true);
          await trigger.click(); await page.keyboard.press('Home');
          const evidence = await panel.evaluate(el => {
            const style = getComputedStyle(el);
            const options = [...el.querySelectorAll('.terrarium-picker-option')].map(option => option.getBoundingClientRect());
            return { gutter: el.offsetWidth - el.clientWidth - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth),
              overflow: el.scrollHeight > el.clientHeight, option: options[0].toJSON(),
              minOptionWidth: Math.min(...options.map(rect => rect.width)), minOptionHeight: Math.min(...options.map(rect => rect.height)),
              nameColumnWidth: el.querySelector('.terrarium-picker-option-name').getBoundingClientRect().width };
          });
          const evidencePath = info.outputPath(`native-gutter-${viewport.width}-${scale * 100}.json`);
          await fs.promises.writeFile(evidencePath, JSON.stringify(evidence, null, 2));
          await info.attach(`native-gutter-${viewport.width}-${scale * 100}`, { path: evidencePath, contentType: 'application/json' });
          expect(evidence.overflow, 'the fixture actually needs its native vertical scrollbar').toBe(true);
          expect(evidence.gutter, 'the native scrollbar consumes measured horizontal space').toBeGreaterThan(0);
          expect(evidence.minOptionWidth, 'classic scrollbars must not shrink any option below 44px').toBeGreaterThanOrEqual(44);
          expect(evidence.minOptionHeight).toBeGreaterThanOrEqual(44);
          expectPickerPlacement(await pickerMetrics(page), `${viewport.width}px classic gutter, ${scale * 100}% text`);
          expect(await page.evaluate(() => scrollY), 'native scrollbar mode does not force document scrolling on open').toBe(0);
          await expectWholePickerWord(panel.getByRole('option').first());
          await page.screenshot({ path: info.outputPath(`native-gutter-${viewport.width}-${scale * 100}.png`), animations: 'disabled' });
          await expectPickerNameReachable(page, panel.getByRole('option').first(), true);
          await page.keyboard.press('End'); await expect(panel.getByRole('option').last()).toBeFocused();
          await page.keyboard.press('Escape'); await expect(trigger).toBeFocused();
        }
      }
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });
});

test('genuinely cramped picker keeps a readable trigger-anchored frame reachable by deliberate document scroll', async ({ page }) => {
  const errors = await openHeader(page);
  await page.setViewportSize({ width: 700, height: 120 });
  await settleHeader(page, 2, true, LONG_NAME);
  const trigger = page.locator('#terrarium-picker-trigger');
  const panel = page.locator('#terrarium-picker-panel');
  await trigger.click();
  const opening = await pickerMetrics(page);
  expect(opening.scrollTop, 'opening never forces document scrolling').toBe(0);
  expect(opening.panel.top - opening.trigger.bottom).toBeCloseTo(opening.gap, 1);
  const readable = await panel.evaluate(el => {
    const style = getComputedStyle(el);
    const range = document.createRange();
    range.selectNodeContents(el.querySelector('.terrarium-picker-option-name'));
    return { innerHeight: el.clientHeight - 2 * parseFloat(style.paddingTop), lineHeight: range.getClientRects()[0].height,
      documentHeight: document.documentElement.scrollHeight };
  });
  expect(readable.innerHeight).toBeGreaterThanOrEqual(Math.max(44, readable.lineHeight));
  expect(readable.documentHeight, 'the entire frame remains inside the document scroll range').toBeGreaterThanOrEqual(opening.panel.bottom);
  await page.mouse.move(698, 60);
  await page.mouse.wheel(0, Math.ceil(opening.panel.bottom - opening.height + opening.gap));
  await expect(panel).toBeInViewport({ ratio: 1 });
  expectPickerPlacement(await pickerMetrics(page), 'deliberately scrolled cramped viewport');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  expect(await page.evaluate(() => scrollY), 'focus return restores the opening viewport').toBe(0);
  expect(errors).toEqual([]);
});

test('header-owned picker remains trigger-anchored and keyboard reachable at mobile, ultrawide and short landscape', async ({ page }) => {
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
    const geometry = await pickerMetrics(page);
    expectPickerPlacement(geometry, `${viewport.width}px keyboard picker`);
    expect(geometry.scrollTop, 'opening does not force document scrolling').toBe(0);
    expect(viewport.height > 500 || geometry.headerPosition === 'relative', 'short landscape keeps natural document scrolling and the menu above navigation').toBe(true);
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await expect(panel).toBeHidden();
    await expect(page.locator('#date-select')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Shift+Tab');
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
  // Measure a mobile page from first layout. The date is already hidden on Overview,
  // so its visibility cannot tell us when a desktop-to-mobile resize has settled.
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = await openHeader(page);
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
