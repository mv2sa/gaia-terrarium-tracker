const fs = require('fs');
const { chromium, expect, test } = require('./smoke-server-fixture');

const FIRST_PAINT_CANVAS = 'rgb(5, 13, 5)';
const FIRST_PAINT_TEXT = 'rgb(241, 248, 241)';
const HEADER_VIEWPORTS = [
  { name: 'minimum mobile', width: 320, height: 692, mobile: true },
  { name: 'mobile', width: 390, height: 844, mobile: true },
  { name: 'desktop breakpoint', width: 769, height: 900, titleLeft: 72, headerHeight: 91.59375 },
  { name: 'desktop', width: 1280, height: 900, titleLeft: 72, headerHeight: 91.59375 },
  { name: 'wide desktop', width: 1440, height: 1000, titleLeft: 72, headerHeight: 91.59375 }
];
const LONG_ENCLOSURE_NAME = 'North Conservatory Cloud Forest Habitat With An Exceptionally Long Enclosure Name';
const SHORT_ENCLOSURE_NAME = 'Gaia';
const MOBILE_HEADER_CONTENT_EDGE = 20;
// The white-X reference is 117px from the left in an 898px-wide screenshot.
const MOBILE_BRAND_MARK_ANCHOR_RATIO = 117 / 898;

function rectanglesIntersect(first, second) {
  return !(
    first.right <= second.left
    || first.left >= second.right
    || first.bottom <= second.top
    || first.top >= second.bottom
  );
}

async function setHeaderSwitcherState(page, { name, switchable }) {
  await page.evaluate(({ enclosureName, isSwitchable }) => {
    const shell = document.querySelector('.terrarium-switcher-shell');
    const label = document.querySelector('.terrarium-switcher-label');
    const trigger = document.querySelector('#terrarium-picker-trigger');
    document.querySelector('#terrarium-logo-name').textContent = enclosureName;
    shell.classList.toggle('no-switch', !isSwitchable);
    label.classList.toggle('no-switch', !isSwitchable);
    trigger.disabled = !isSwitchable;
    trigger.setAttribute('aria-disabled', isSwitchable ? 'false' : 'true');
  }, { enclosureName: name, isSwitchable: switchable });
}

async function loadResponsiveHeaderSource(page) {
  await page.evaluate(() => new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/css/06-observations-timeline.css?header-responsive-source';
    link.dataset.headerResponsiveSource = '';
    link.onload = resolve;
    link.onerror = () => reject(new Error('Unable to load the responsive header source partial'));
    document.head.appendChild(link);
  }));
}

async function expectHeaderBrandGeometry(page, viewport, { name, switchable }) {
  await page.setViewportSize({ width: viewport.width, height: viewport.height });
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await setHeaderSwitcherState(page, { name, switchable });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator('.app-header')).toBeVisible();
  await expect(page.locator('.app-header-brand-mark')).toHaveCSS('width', '48px');
  await expect(page.locator('.app-header-brand-mark')).toHaveCSS('height', '48px');
  if (name === LONG_ENCLOSURE_NAME) {
    await expect(page.locator('#terrarium-logo-name')).toHaveCSS('overflow', 'hidden');
    await expect(page.locator('#terrarium-logo-name')).toHaveCSS('text-overflow', 'ellipsis');
    await expect(page.locator('#terrarium-logo-name')).toHaveCSS('white-space', 'nowrap');
  }

  const layout = await page.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    const header = document.querySelector('.app-header');
    const mark = document.querySelector('.app-header-brand-mark');
    const name = document.querySelector('#terrarium-logo-name');
    const emojiRect = rect('.logo-emoji');
    const nameRect = rect('#terrarium-logo-name');
    const headerRect = header.getBoundingClientRect();
    const headerHeightWithMark = headerRect.height;
    const visibleTitle = {
      left: Math.min(emojiRect.left, nameRect.left),
      right: Math.max(emojiRect.right, nameRect.right),
      top: Math.min(emojiRect.top, nameRect.top),
      bottom: Math.max(emojiRect.bottom, nameRect.bottom)
    };
    visibleTitle.center = (visibleTitle.left + visibleTitle.right) / 2;
    const switcherShell = rect('.terrarium-switcher-shell');
    switcherShell.center = (switcherShell.left + switcherShell.right) / 2;
    const result = {
      viewportWidth: window.innerWidth,
      header: headerRect.toJSON(),
      headerPaddingLeft: parseFloat(getComputedStyle(header).paddingLeft),
      headerHeightWithMark,
      mark: rect('.app-header-brand-mark'),
      title: rect('.terrarium-logo-title'),
      visibleTitle,
      switcher: rect('#terrarium-picker-trigger'),
      switcherShell,
      branding: rect('.logo-container'),
      status: rect('.header-status'),
      logoTextMarginLeft: getComputedStyle(document.querySelector('.logo-text')).marginLeft,
      markPosition: getComputedStyle(mark).position,
      nameClientWidth: name.clientWidth,
      nameScrollWidth: name.scrollWidth,
      titleEllipsized: name.scrollWidth > name.clientWidth,
      pageOverflows: document.documentElement.scrollWidth > document.documentElement.clientWidth
    };
    mark.style.display = 'none';
    result.headerHeightWithoutMark = header.getBoundingClientRect().height;
    mark.style.removeProperty('display');
    return result;
  });

  expect(layout.viewportWidth, `${viewport.name}: viewport width`).toBe(viewport.width);
  expect(layout.mark.width, `${viewport.name}: mark width`).toBe(48);
  expect(layout.mark.height, `${viewport.name}: mark height`).toBe(48);
  expect(layout.markPosition, `${viewport.name}: mark stays out of flow`).toBe('absolute');
  expect(layout.headerHeightWithMark, `${viewport.name}: header height`).toBeCloseTo(layout.headerHeightWithoutMark, 3);
  expect(layout.pageOverflows, `${viewport.name}: horizontal overflow`).toBe(false);
  expect(rectanglesIntersect(layout.mark, layout.switcher), `${viewport.name}: mark/switcher intersection`).toBe(false);
  expect(rectanglesIntersect(layout.mark, layout.status), `${viewport.name}: mark/status intersection`).toBe(false);
  if (!viewport.mobile) {
    expect(layout.logoTextMarginLeft, `${viewport.name}: branding text gutter`).toBe('44px');
    expect(layout.visibleTitle.left, `${viewport.name}: desktop title anchor`).toBeCloseTo(viewport.titleLeft, 3);
    expect(layout.visibleTitle.left - layout.mark.right, `${viewport.name}: mark-to-visible-title gap`).toBeCloseTo(4, 3);
    layout.markToVisibleTitleGap = layout.visibleTitle.left - layout.mark.right;
    expect(layout.headerHeightWithMark, `${viewport.name}: unchanged desktop header height`).toBeCloseTo(viewport.headerHeight, 3);
    expect(rectanglesIntersect(layout.branding, layout.status), `${viewport.name}: branding/status intersection`).toBe(false);
  } else {
    const brandingCenter = (layout.branding.left + layout.branding.right) / 2;
    layout.centerDelta = layout.visibleTitle.center - brandingCenter;
    layout.switcherCenterDelta = layout.switcherShell.center - brandingCenter;
    layout.leftTitleLane = layout.visibleTitle.left - layout.branding.left;
    layout.rightTitleLane = layout.branding.right - layout.visibleTitle.right;
    layout.markToVisibleTitleGap = layout.visibleTitle.left - layout.mark.right;
    const headerContentLeft = layout.header.left + layout.headerPaddingLeft;
    const markCenter = (layout.mark.left + layout.mark.right) / 2;
    const expectedMarkCenter = viewport.width * MOBILE_BRAND_MARK_ANCHOR_RATIO;
    expect(layout.logoTextMarginLeft, `${viewport.name}: removed mobile displacement`).toBe('0px');
    expect(layout.visibleTitle.center, `${viewport.name}: visible title center`).toBeCloseTo(brandingCenter, 0);
    expect(layout.switcherShell.center, `${viewport.name}: switcher shell center`).toBeCloseTo(brandingCenter, 0);
    expect(layout.visibleTitle.center, `${viewport.name}: title centered in viewport`).toBeCloseTo(viewport.width / 2, 0);
    expect(layout.switcherShell.center, `${viewport.name}: shell centered in viewport`).toBeCloseTo(viewport.width / 2, 0);
    expect(headerContentLeft, `${viewport.name}: mobile header content edge`).toBeCloseTo(MOBILE_HEADER_CONTENT_EDGE, 3);
    expect(layout.branding.left, `${viewport.name}: branding follows header edge`).toBeCloseTo(headerContentLeft, 3);
    expect(markCenter, `${viewport.name}: mark follows the 13% viewport anchor`).toBeCloseTo(expectedMarkCenter, 0);
    expect(layout.mark.left, `${viewport.name}: full mark stays inside the viewport`).toBeGreaterThanOrEqual(0);
    expect(layout.mark.right, `${viewport.name}: mark stays inside the viewport`).toBeLessThanOrEqual(viewport.width);
    expect(rectanglesIntersect(layout.mark, layout.visibleTitle), `${viewport.name}: mark/title intersection`).toBe(false);
    expect(layout.markToVisibleTitleGap, `${viewport.name}: mark/title clearance`).toBeGreaterThan(0);
    expect(layout.leftTitleLane, `${viewport.name}: left title lane`).toBeGreaterThanOrEqual(52);
    expect(layout.rightTitleLane, `${viewport.name}: right title lane`).toBeGreaterThanOrEqual(52);
    if (name === LONG_ENCLOSURE_NAME) {
      expect(layout.titleEllipsized, `${viewport.name}: long name ellipsis`).toBe(true);
    } else {
      expect(layout.titleEllipsized, `${viewport.name}: short name remains complete`).toBe(false);
    }
    if (!switchable) {
      expect(layout.switcherShell.width, `${viewport.name}: no-switch shell has no chevron padding`)
        .toBeCloseTo(layout.visibleTitle.right - layout.visibleTitle.left, 3);
    } else {
      expect(layout.switcher.left, `${viewport.name}: touch trigger starts with the visible title`)
        .toBeLessThanOrEqual(layout.visibleTitle.left);
      expect(layout.switcher.right, `${viewport.name}: touch trigger contains the visible title`)
        .toBeGreaterThanOrEqual(layout.visibleTitle.right);
    }
    const statusClearance = layout.status.top - layout.branding.bottom;
    expect(statusClearance, `${viewport.name}: stacked branding/status clearance`).toBeGreaterThan(0);
    expect(statusClearance, `${viewport.name}: preserved vertical clearance`).toBeCloseTo(15, 3);
    layout.statusClearance = statusClearance;
  }
  return layout;
}

test('mobile app keeps a dark canvas while index.css is delayed', async ({}, testInfo) => {
  const chromiumPath = chromium.executablePath();
  test.skip(!fs.existsSync(chromiumPath), `Chromium is not installed at ${chromiumPath}; run npx playwright install chromium.`);

  let browser;
  try {
    browser = await chromium.launch();
  } catch (error) {
    test.skip(true, `Chromium could not launch in this environment: ${error.message}`);
  }

  const context = await browser.newContext({
    baseURL: testInfo?.project?.use?.baseURL || process.env.SMOKE_BASE_URL,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true
  });
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({
    contentType: 'text/css',
    body: ''
  }));
  await context.route('https://fonts.gstatic.com/**', route => route.fulfill({
    contentType: 'font/woff2',
    body: ''
  }));
  let releaseCss;
  let notifyCssRequested;
  const cssRequested = new Promise(resolve => { notifyCssRequested = resolve; });
  const cssReleased = new Promise(resolve => { releaseCss = resolve; });
  await context.route('**/index.css', async route => {
    notifyCssRequested();
    await cssReleased;
    await route.continue();
  });

  const page = await context.newPage();
  try {
    const navigation = page.goto('/', { waitUntil: 'domcontentloaded' });
    await cssRequested;
    await page.waitForFunction(() => document.body !== null);

    await expect(page.locator('#app-loading-splash')).toBeVisible();
    await expect(page.locator('#app-loading-splash-eyebrow')).toHaveText('Gaia Terrarium Tracker');
    await expect(page.locator('#app-loading-splash-mark .gaia-compact-mark')).toBeVisible();
    await expect(page.locator('#app-loading-splash-mark')).toHaveCSS('width', '160px');
    await expect(page.locator('#app-loading-splash-mark')).toHaveCSS('height', '160px');
    await expect(page.locator('#app-loading-splash')).toHaveAttribute('aria-label', 'Gaia Terrarium Tracker is preparing your enclosure');
    await expect(page.getByRole('status')).toContainText('Preparing your enclosure…');
    await expect(page.locator('.app-header')).toBeHidden();
    const beforeCss = await page.evaluate(() => ({
      canvas: getComputedStyle(document.documentElement).backgroundColor,
      body: getComputedStyle(document.body).backgroundColor,
      text: getComputedStyle(document.body).color,
      colorScheme: document.querySelector('meta[name="color-scheme"]')?.content,
      themeColor: document.querySelector('meta[name="theme-color"]')?.content
    }));
    expect(beforeCss).toEqual({
      canvas: FIRST_PAINT_CANVAS,
      body: FIRST_PAINT_CANVAS,
      text: FIRST_PAINT_TEXT,
      colorScheme: 'dark',
      themeColor: '#050d05'
    });

    releaseCss();
    await navigation;
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('.app-header')).toBeVisible();
    await expect(page.locator('.app-header-brand-mark')).toBeVisible();
    await expect(page.locator('.app-header-brand-mark')).toHaveAttribute('src', '/assets/brand/gaia-compact.svg');
    await loadResponsiveHeaderSource(page);
    await expect(page.locator('link[data-header-responsive-source]')).toHaveAttribute(
      'href',
      '/css/06-observations-timeline.css?header-responsive-source'
    );
    const geometryResults = [];
    const mobileScenarios = [
      { name: LONG_ENCLOSURE_NAME, switchable: true },
      { name: LONG_ENCLOSURE_NAME, switchable: false },
      { name: SHORT_ENCLOSURE_NAME, switchable: true },
      { name: SHORT_ENCLOSURE_NAME, switchable: false }
    ];
    for (const viewport of HEADER_VIEWPORTS) {
      const scenarios = viewport.mobile ? mobileScenarios : [{ name: 'Smoke Enclosure', switchable: true }];
      for (const scenario of scenarios) {
        geometryResults.push({
          viewport: viewport.name,
          name: scenario.name,
          switchable: scenario.switchable,
          layout: await expectHeaderBrandGeometry(page, viewport, scenario)
        });
      }
    }
    console.info('Header geometry:', JSON.stringify(geometryResults));
    await expect(page.locator('body')).toHaveCSS('background-color', FIRST_PAINT_CANVAS);
  } finally {
    releaseCss?.();
    await context.close();
    await browser.close();
  }
});

test('splash stays visible while the app module is delayed and exposes a retry after module failure', async ({ page }) => {
  let releaseModule;
  let notifyModuleRequested;
  let notifyModuleAborted;
  const moduleRequested = new Promise(resolve => { notifyModuleRequested = resolve; });
  const moduleReleased = new Promise(resolve => { releaseModule = resolve; });
  const moduleAborted = new Promise(resolve => { notifyModuleAborted = resolve; });
  await page.route('**/app.js', async route => {
    notifyModuleRequested();
    await moduleReleased;
    await route.abort('failed');
    notifyModuleAborted();
  });

  const navigation = page.goto('/', { waitUntil: 'commit' });
  await moduleRequested;
  await expect(page.locator('#app-loading-splash')).toBeVisible();
  await expect(page.locator('.app-header')).toBeHidden();

  releaseModule();
  await moduleAborted;
  const failedAt = Date.now();
  await navigation;
  // On a heavily loaded runner under parallel suite execution, allow up to 10s for the browser to
  // process the network abort, fire the script error event, and update the splash failure state.
  await expect(page.getByRole('alert')).toContainText('did not finish loading', { timeout: 10_000 });
  const revealedAfterFailureMs = Date.now() - failedAt;
  await expect(page.getByRole('button', { name: 'Reload workspace' })).toBeVisible();
  await expect(page.locator('#app-loading-splash')).toHaveCSS('opacity', '1');
  await expect(page.locator('.app-header')).toBeVisible();
  // Error/fail-safe handoff must stay immediate and never wait out the normal-success minimum
  // visible duration (MIN_VISIBLE_MS = 1500) below. On a heavily loaded runner, allow sufficient
  // scheduling margin (1400ms) to ensure the failure path never waited for normal success (1500ms).
  expect(revealedAfterFailureMs).toBeLessThan(1400);
});

test('larger splash remains fully usable in short landscape', async ({ page }, info) => {
  await page.setViewportSize({ width: 844, height: 390 });
  let releaseModule;
  let notifyModuleRequested;
  const moduleRequested = new Promise(resolve => { notifyModuleRequested = resolve; });
  const moduleReleased = new Promise(resolve => { releaseModule = resolve; });
  await page.route('**/app.js', async route => {
    notifyModuleRequested();
    await moduleReleased;
    await route.continue();
  });

  const navigation = page.goto('/', { waitUntil: 'commit' });
  await moduleRequested;
  const splash = page.locator('#app-loading-splash');
  const card = page.locator('#app-loading-splash-card');
  await expect(splash).toBeVisible();
  await expect(page.locator('#app-loading-splash-mark')).toHaveCSS('width', '160px');
  await expect(page.getByRole('status')).toContainText('Preparing your enclosure…');
  const geometry = await Promise.all([
    splash.boundingBox(),
    card.boundingBox(),
    page.locator('.app-loading-splash-growth').boundingBox()
  ]);
  const [splashBox, cardBox, growthBox] = geometry;
  const bottom = box => box.y + box.height;
  expect(cardBox.y).toBeGreaterThanOrEqual(splashBox.y);
  expect(bottom(cardBox)).toBeLessThanOrEqual(bottom(splashBox));
  expect(bottom(growthBox)).toBeLessThanOrEqual(bottom(splashBox));
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
  await page.screenshot({ path: info.outputPath('splash-160-landscape.png'), animations: 'disabled' });
  for (const viewport of [{ width: 320, height: 720 }, { width: 390, height: 844 }, { width: 844, height: 280 }]) {
    await page.setViewportSize(viewport);
    const layout = await card.evaluate(el => ({ top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom,
      scrollHeight: el.parentElement.scrollHeight, clientHeight: el.parentElement.clientHeight,
      overflow: getComputedStyle(el.parentElement).overflowY }));
    expect(layout.top).toBeGreaterThanOrEqual(0);
    expect(layout.overflow).toBe('auto');
    if (viewport.height >= 390) expect(layout.bottom).toBeLessThanOrEqual(viewport.height);
    else expect(layout.scrollHeight).toBeGreaterThan(layout.clientHeight);
    await page.screenshot({ path: info.outputPath(`splash-160-${viewport.width}x${viewport.height}.png`), animations: 'disabled' });
    if (viewport.height < 390) {
      // The top capture is intentionally shorter than the card. Prove the rest is reachable
      // through the real overflow container, not merely that it reports excess scroll height.
      await splash.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await expect.poll(() => splash.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      const scrolledSplash = await splash.boundingBox();
      for (const selector of ['#app-loading-splash-title', '#app-loading-splash-copy', '.app-loading-splash-growth']) {
        const content = page.locator(selector);
        await expect(content).toBeInViewport({ ratio: 1 });
        const box = await content.boundingBox();
        expect(box.y).toBeGreaterThanOrEqual(scrolledSplash.y);
        expect(bottom(box)).toBeLessThanOrEqual(bottom(scrolledSplash));
      }
      await page.screenshot({ path: info.outputPath(`splash-160-${viewport.width}x${viewport.height}-bottom.png`), animations: 'disabled' });
    }
  }

  releaseModule();
  await navigation;
});

test('normal successful handoff keeps the splash visible for at least 1.5s before revealing the dashboard', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeVisible();

  // `performance.timeOrigin` is the browser's own navigation-start reference for this page load,
  // read in-page rather than from a Node-side `Date.now()` captured around the Playwright
  // `page.goto()` call. Nothing blocks HTML parsing before the inline splash script runs (the
  // stylesheet link is `media="print"` and fonts are only preconnected), so this is effectively
  // the same moment the script's own `shownAt = Date.now()` executes -- not an external-navigation
  // approximation of it.
  const pageStart = await page.evaluate(() => performance.timeOrigin);

  // Resolve with an in-page timestamp taken at the instant the splash script's `reveal()` adds
  // `app-shell-ready` -- the real hand-off decision the 1.5s minimum gates -- rather than when the
  // *subsequent* 240ms opacity fade finishes removing the element from the accessibility tree.
  const revealedAt = await page.waitForFunction(() => (
    document.body.classList.contains('app-shell-ready') ? performance.timeOrigin + performance.now() : false
  ), null, { timeout: 5000 }).then(handle => handle.jsonValue());

  const elapsedMs = revealedAt - pageStart;

  // Both timestamps come from the page's own clock, so this directly proves the inline
  // MIN_VISIBLE_MS = 1500 enforcement with no external-navigation slack and no below-spec
  // tolerance.
  expect(elapsedMs).toBeGreaterThanOrEqual(1500);

  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('.app-header')).toBeVisible();
});
