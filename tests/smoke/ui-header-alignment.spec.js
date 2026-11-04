const fs = require('fs');
const path = require('path');
const { bundleCss } = require('../../scripts/build-css');
const { expect, test } = require('./smoke-server-fixture');

const LONG_NAME = 'North Conservatory Cloud Forest Habitat With An Exceptionally Long Enclosure Name';
const ENCLOSURES = [
  { id: 'header-cloud-forest', name: LONG_NAME, icon: '🌿', has_camera: false, has_sensors: false },
  { id: 'header-meadow', name: 'Meadow', icon: '🌱', has_camera: false, has_sensors: false }
];
const VIEWPORTS = [
  { width: 320, height: 900 },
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

async function settleHeader(page, scale = 1, date = false) {
  await page.evaluate(({ scale, date }) => {
    document.documentElement.style.fontSize = `${scale * 100}%`;
    document.querySelector('.date-picker-container').hidden = !date;
    document.querySelector('.terrarium-switcher-label').textContent = date ? 'Current enclosure' : 'Timeline & Settings enclosure';
    window.scrollTo(0, 0);
    window.dispatchEvent(new Event('resize'));
  }, { scale, date });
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
    const header = rect('.app-header');
    const mark = rect('.app-header-brand-mark');
    const label = visible('.terrarium-switcher-label') ? rect('.terrarium-switcher-label') : null;
    const name = rect('#terrarium-logo-name');
    const emoji = rect('.logo-emoji');
    const subtitle = rect('.logo-text p');
    // Measure the actual copy line boxes, not .header-enclosure-context or the
    // overlaid 44px button. Desktop keeps its subtitle beside the brand mark.
    const copy = [label, name, emoji].filter(Boolean);
    if (window.innerWidth > 768) copy.push(subtitle);
    const copyTop = Math.min(...copy.map(box => box.top));
    const copyBottom = Math.max(...copy.map(box => box.bottom));
    const headerStyle = getComputedStyle(element('.app-header'));
    const rootStyle = getComputedStyle(document.documentElement);
    const nameStyle = getComputedStyle(element('#terrarium-logo-name'));
    const contents = ['.app-header-brand-mark', '#terrarium-logo-name', '.logo-emoji', '.logo-text p', '.terrarium-switcher-label', '.status-item', '#date-select']
      .filter(visible).map(selector => ({ selector, ...rect(selector) }));
    const nav = rect('.sidebar-nav');
    return {
      header, nav, mark, name, emoji, label, subtitle, contents,
      trigger: rect('#terrarium-picker-trigger'),
      copyCenterOffset: (copyTop + copyBottom - mark.top - mark.bottom) / 2,
      headerPosition: headerStyle.position,
      stickyTop: parseFloat(getComputedStyle(element('.control-panel')).top),
      measuredHeight: parseFloat(rootStyle.getPropertyValue('--app-header-height')),
      space2: parseFloat(rootStyle.getPropertyValue('--space-2')),
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      nameOverflow: element('#terrarium-logo-name').scrollWidth > element('#terrarium-logo-name').clientWidth,
      nameFontSize: parseFloat(nameStyle.fontSize),
      nameEllipsis: nameStyle.textOverflow,
      nameWhiteSpace: nameStyle.whiteSpace,
      nameClipping: nameStyle.overflow,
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

function expectAlignment(metrics, viewport, label) {
  expect(metrics.overflow, `${label}: page overflow`).toBe(false);
  expect(Math.abs(metrics.header.left - metrics.nav.left), `${label}: left shell edge`).toBeLessThanOrEqual(0.5);
  expect(Math.abs(metrics.header.right - metrics.nav.right), `${label}: right shell edge`).toBeLessThanOrEqual(0.5);
  expect(Math.abs(metrics.header.left + metrics.header.right - viewport.width), `${label}: centered header`).toBeLessThanOrEqual(0.5);
  expect(metrics.header.width, `${label}: header no wider than visible navigation`).toBeLessThanOrEqual(metrics.nav.width + 0.5);
  expect(Math.abs(metrics.copyCenterOffset), `${label}: visible label/name line boxes centered on mark`).toBeLessThanOrEqual(1.5);
  expect(metrics.contextTransform).toBe('none');
  expect(metrics.titleTransform).toBe('none');
  expect(metrics.mark.width).toBeGreaterThanOrEqual(72);
  expect(metrics.mark.width).toBeLessThanOrEqual(88);
  expect(metrics.mark.height).toBe(metrics.mark.width);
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
  for (const [index, box] of metrics.contents.entries()) {
    expect(box.left, `${label}: ${box.selector} left`).toBeGreaterThanOrEqual(metrics.header.left);
    expect(box.right, `${label}: ${box.selector} right`).toBeLessThanOrEqual(metrics.header.right);
    expect(box.top, `${label}: ${box.selector} top`).toBeGreaterThanOrEqual(metrics.header.top);
    expect(box.bottom, `${label}: ${box.selector} bottom`).toBeLessThanOrEqual(metrics.header.bottom);
    for (const next of metrics.contents.slice(index + 1)) {
      expect(intersects(box, next), `${label}: ${box.selector} does not overlap ${next.selector}`).toBe(false);
    }
  }
  if (viewport.width <= 768) expect(metrics.mark.left, `${label}: unchanged mobile content inset`).toBe(20);
  if (viewport.height <= 500) expect(metrics.headerPosition).toBe('static');
  if (viewport.width >= 1025 && metrics.headerPosition === 'sticky') {
    expect(Math.abs(metrics.stickyTop - metrics.header.height - metrics.space2), `${label}: nav follows measured header`).toBeLessThanOrEqual(0.5);
  }
}

for (const viewport of VIEWPORTS) {
  test(`header shell and visible copy align at ${viewport.width}x${viewport.height}`, async ({ page }) => {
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
    for (const scale of [1, 2]) {
      for (const date of [false, true]) {
        await settleHeader(page, scale, date);
        const metrics = await headerMetrics(page);
        expectAlignment(metrics, viewport, `${viewport.width}px, ${scale * 100}% text, date=${date}`);
        expect(viewport.width > 1280 || metrics.nameOverflow,
          'at widths up to 1280px the long name is ellipsized without losing its accessible name').toBe(true);
      }
    }
    await settleHeader(page);
    await page.evaluate(() => { document.querySelector('#terrarium-logo-name').textContent = 'Meadow'; });
    expectAlignment(await headerMetrics(page), viewport, `${viewport.width}px short name`);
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
    await trigger.click();
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('option')).toHaveCount(2);
    const geometry = await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
      const panel = document.querySelector('#terrarium-picker-panel');
      return {
        panel: rect('#terrarium-picker-panel'),
        contentBottom: Math.max(rect('.logo-container').bottom, rect('.header-status').bottom),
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
  }
  expect(errors).toEqual([]);
});

test('single enclosure keeps its name balanced and exposes no switch action', async ({ page }) => {
  const errors = await openHeader(page, { single: true });
  for (const viewport of [VIEWPORTS[0], VIEWPORTS[1], VIEWPORTS[7], VIEWPORTS[9]]) {
    await page.setViewportSize(viewport);
    for (const scale of [1, 2]) {
      await settleHeader(page, scale);
      await expect(page.locator('#terrarium-picker-trigger')).toBeDisabled();
      await expect(page.locator('.terrarium-switcher-label')).toBeHidden();
      await expect(page.locator('.terrarium-picker-chevron')).toBeHidden();
      await expect(page.locator('#terrarium-picker-panel')).toBeHidden();
      expectAlignment(await headerMetrics(page), viewport, `${viewport.width}px single enclosure, ${scale * 100}% text`);
    }
  }
  expect(errors).toEqual([]);
});
