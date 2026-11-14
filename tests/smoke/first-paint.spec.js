const fs = require('fs');
const { chromium, expect, test } = require('./smoke-server-fixture');

const FIRST_PAINT_CANVAS = 'rgb(5, 13, 5)';
const FIRST_PAINT_TEXT = 'rgb(241, 248, 241)';
const HEADER_VIEWPORTS = [
  { name: 'minimum mobile', width: 320, height: 692 },
  { name: 'mobile', width: 390, height: 844 },
  { name: 'tablet', width: 700, height: 900 },
  { name: 'mobile breakpoint', width: 768, height: 900 },
  { name: 'desktop breakpoint', width: 769, height: 900 },
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'short landscape', width: 700, height: 320 }
];
const LONG_ENCLOSURE_NAME = 'North Conservatory Cloud Forest Habitat With An Exceptionally Long Enclosure Name';
const SHORT_ENCLOSURE_NAME = 'Gaia';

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

async function expectHeaderBrandGeometry(page, viewport, { name, switchable, textScale = 1, date = false }) {
  await page.setViewportSize({ width: viewport.width, height: viewport.height });
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await setHeaderSwitcherState(page, { name, switchable });
  await page.evaluate(({ textScale, date }) => {
    document.documentElement.style.fontSize = `${textScale * 100}%`;
    document.querySelector('.date-picker-container').hidden = !date;
    window.scrollTo(0, 0);
  }, { textScale, date });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(async () => {
    await document.fonts.ready;
    // Measure settled enlarged text, not an intermediate frame of a finite header transition.
    const header = document.querySelector('.app-header');
    await Promise.all(header.getAnimations({ subtree: true })
      .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
      .map(animation => animation.finished.catch(() => {})));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(page.locator('.app-header')).toBeVisible();
  await expect(page.locator('#terrarium-logo-name')).toHaveCSS('overflow', 'hidden');
  await expect(page.locator('#terrarium-logo-name')).toHaveCSS('white-space', 'nowrap');
  await expect(page.locator('#terrarium-logo-name')).toHaveCSS('text-overflow', 'ellipsis');
  await expect(page.locator('#terrarium-picker-trigger')).toHaveAccessibleName(`Timeline & Settings enclosure ${name}`);
  const layout = await page.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    const header = document.querySelector('.app-header');
    const mark = document.querySelector('.app-header-brand-mark');
    const headerRect = header.getBoundingClientRect();
    return {
      viewportWidth: window.innerWidth,
      header: headerRect.toJSON(),
      headerPaddingLeft: parseFloat(getComputedStyle(header).paddingLeft),
      mark: rect('.app-header-brand-mark'),
      link: rect('#gaia-overview-link'),
      title: rect('.terrarium-logo-title'),
      switcher: rect('#terrarium-picker-trigger'),
      switcherShell: rect('.terrarium-switcher-shell'),
      branding: rect('.logo-container'),
      content: ['.terrarium-switcher-label', '.logo-emoji', '#terrarium-logo-name', '.terrarium-picker-chevron', '.logo-text p', '#date-select']
        .filter(selector => document.querySelector(selector).getClientRects().length).map(rect),
      nameWidth: document.querySelector('#terrarium-logo-name').clientWidth,
      nameScrollWidth: document.querySelector('#terrarium-logo-name').scrollWidth,
      nameFontSize: parseFloat(getComputedStyle(document.querySelector('#terrarium-logo-name')).fontSize),
      markPosition: getComputedStyle(mark).position,
      linkPosition: getComputedStyle(document.querySelector('#gaia-overview-link')).position,
      pageOverflows: document.documentElement.scrollWidth > document.documentElement.clientWidth
    };
  });

  expect(layout.viewportWidth, `${viewport.name}: viewport width`).toBe(viewport.width);
  expect(layout.mark.width, `${viewport.name}: responsive mark retains its touch target`).toBeGreaterThanOrEqual(44);
  expect(layout.mark.height).toBeCloseTo(layout.mark.width, 2);
  expect(layout.link.width).toBeCloseTo(layout.mark.width, 2);
  expect(layout.link.height).toBeCloseTo(layout.mark.height, 2);
  expect(layout.markPosition).toBe('static');
  expect(layout.linkPosition).toBe('static');
  expect(layout.pageOverflows, `${viewport.name}: horizontal overflow`).toBe(false);
  expect(layout.header.height, `${viewport.name}: compact header fits the viewport`).toBeLessThanOrEqual(viewport.height);
  if (viewport.width === 320) {
    expect(layout.header.height, JSON.stringify({ message: 'Minimum-width header leaves at least half the screen for navigation/content', name, textScale, layout })).toBeLessThanOrEqual(viewport.height / 2);
  }
  expect(layout.nameWidth, 'Readable name prefix is retained beside emoji/chevron').toBeGreaterThanOrEqual(2 * layout.nameFontSize);
  if (name !== SHORT_ENCLOSURE_NAME) expect(layout.nameScrollWidth).toBeGreaterThan(layout.nameWidth);
  expect(rectanglesIntersect(layout.mark, layout.switcher), `${viewport.name}: mark/switcher intersection`).toBe(false);
  for (const content of layout.content) {
    expect(rectanglesIntersect(layout.link, content), `${viewport.name}: independent logo/content`).toBe(false);
    expect(content.left).toBeGreaterThanOrEqual(layout.header.left);
    expect(content.right).toBeLessThanOrEqual(layout.header.right);
    expect(content.top).toBeGreaterThanOrEqual(layout.header.top);
    expect(content.bottom).toBeLessThanOrEqual(layout.header.bottom);
  }
  for (let first = 0; first < layout.content.length; first++) {
    for (let second = first + 1; second < layout.content.length; second++) {
      expect(rectanglesIntersect(layout.content[first], layout.content[second]), `${viewport.name}: header copy/controls do not overlap`).toBe(false);
    }
  }
  expect(layout.link.left).toBeGreaterThanOrEqual(layout.header.left + layout.headerPaddingLeft);
  expect(layout.link.right).toBeLessThanOrEqual(layout.header.right);
  expect(layout.link.top).toBeGreaterThanOrEqual(layout.header.top);
  expect(layout.link.bottom).toBeLessThanOrEqual(layout.header.bottom);
  // Cramped enlarged-text layouts put the mark above full-width copy.
  if (viewport.width < 488 && textScale === 2) {
    expect(layout.branding.top, `${viewport.name}: enlarged copy gets a full row below the logo`).toBeGreaterThanOrEqual(layout.link.bottom);
    expect(layout.link.left + layout.link.right, `${viewport.name}: stacked mark centers on the page`).toBeCloseTo(viewport.width, 1);
  } else {
    expect(layout.branding.left, `${viewport.name}: text stays beside the logo`).toBeGreaterThanOrEqual(layout.link.right);
    expect(layout.branding.top, `${viewport.name}: shared logo/text row`).toBeLessThan(layout.link.bottom);
    expect(layout.branding.bottom, `${viewport.name}: shared logo/text row`).toBeGreaterThan(layout.link.top);
  }
  expect(rectanglesIntersect(layout.link, layout.switcherShell), `${viewport.name}: independent logo/enclosure shell`).toBe(false);
  expect(rectanglesIntersect(layout.link, layout.switcher), `${viewport.name}: independent logo/enclosure targets`).toBe(false);
  expect(layout.switcher.width).toBeGreaterThanOrEqual(44);
  expect(layout.switcher.height).toBeGreaterThanOrEqual(44);
  if (switchable) {
    expect(layout.switcher.left).toBeLessThanOrEqual(layout.title.left);
    expect(layout.switcher.right).toBeGreaterThanOrEqual(layout.title.right);
  }
  return layout;
}

test('mobile app keeps a dark canvas while index.css is delayed', async ({}, testInfo) => {
  const chromiumPath = chromium.executablePath();
  if (!fs.existsSync(chromiumPath)) {
    throw new Error(`Chromium is not installed at ${chromiumPath}; run npx playwright install chromium.`);
  }

  const browser = await chromium.launch();

  const context = await browser.newContext({
    baseURL: testInfo?.project?.use?.baseURL || process.env.SMOKE_BASE_URL,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true
  });
  await context.route('**/api/terrariums', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      scope: 'real',
      default_terrarium: 'gaia',
      terrariums: [{ id: 'gaia', name: SHORT_ENCLOSURE_NAME }],
      needs_setup: false
    })
  }));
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
    // Test the single production-built cascade, never a partial injected above later overrides.
    const localStylesheets = await page.locator('link[rel="stylesheet"]').evaluateAll(links => links
      .filter(link => new URL(link.href).origin === location.origin).map(link => link.getAttribute('href')));
    expect(localStylesheets).toEqual(['index.css']);
    await expect(page.locator('#tab-overview')).toHaveClass(/active/);
    await expect(page.locator('.tab-btn[data-tab="tab-overview"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('body')).toHaveClass(/view-overview/);
    await expect(page.locator('#terrarium-switcher-label')).toHaveText('Timeline & Settings enclosure');
    const geometryResults = [];
    for (const viewport of HEADER_VIEWPORTS) {
      const scenarios = [
        { name: SHORT_ENCLOSURE_NAME, switchable: true, date: true },
        { name: SHORT_ENCLOSURE_NAME, switchable: false },
        { name: LONG_ENCLOSURE_NAME, switchable: true, date: true },
        { name: LONG_ENCLOSURE_NAME, switchable: false },
        { name: 'NorthConservatoryCloudForestHabitatWithAnExceptionallyLongUnbrokenName', switchable: true, textScale: 2, date: true },
        { name: LONG_ENCLOSURE_NAME, switchable: false, textScale: 2, date: true }
      ];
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
    await testInfo.attach('responsive-header-geometry', { body: JSON.stringify(geometryResults), contentType: 'application/json' });
    await expect(page.locator('body')).toHaveCSS('background-color', FIRST_PAINT_CANVAS);
  } finally {
    releaseCss?.();
    await context.close();
    await browser.close();
  }
});

test('splash stays visible while the app module is delayed and exposes a retry after module failure', async ({ page }, testInfo) => {
  let releaseModule;
  let notifyModuleRequested;
  let notifyModuleAborted;
  let nodeAbortCompletedAtMs = null;
  let nodeAlertObservedAtMs = null;
  let browserObservation = null;
  let browserHandoffMs = null;
  const moduleRequested = new Promise(resolve => { notifyModuleRequested = resolve; });
  const moduleReleased = new Promise(resolve => { releaseModule = resolve; });
  const moduleAborted = new Promise(resolve => { notifyModuleAborted = resolve; });
  const readHandoffProbe = () => {
    const probe = globalThis.__firstPaintHandoffProbe;
    if (!probe) return { status: 'unavailable', reason: 'probe-not-installed' };
    const reasons = new Set(['missing-target', 'not-pending', 'observer-unavailable', 'observer-install-failed']);
    const status = ['observed', 'invalid-precondition', 'unavailable'].includes(probe.status) ? probe.status : 'unavailable';
    const reason = reasons.has(probe.reason) ? probe.reason
      : probe.resourceErrorAtMs === null ? 'resource-error-not-observed'
        : probe.failedDomAtMs === null ? 'failed-dom-transition-not-observed' : null;
    const finiteTime = value => Number.isFinite(value) ? value : null;
    return {
      status,
      reason,
      resourceErrorTrusted: probe.resourceErrorTrusted === true,
      resourceErrorAtMs: finiteTime(probe.resourceErrorAtMs),
      beforeDataState: ['loading', 'failed'].includes(probe.beforeDataState) ? probe.beforeDataState : 'other',
      beforeSplashHidden: probe.beforeSplashHidden === true,
      beforeShellReady: probe.beforeShellReady === true,
      failedDomAtMs: finiteTime(probe.failedDomAtMs),
      failedDataState: probe.failedDataState === 'failed' ? 'failed' : 'other',
      failedShellReady: probe.failedShellReady === true,
      failedSplashHidden: probe.failedSplashHidden === true
    };
  };

  try {
    await page.route('**/app.js', async route => {
      notifyModuleRequested();
      await moduleReleased;
      await route.abort('failed');
      notifyModuleAborted();
    });

    await page.addInitScript(() => {
      const probe = {
        status: 'waiting',
        reason: null,
        resourceErrorTrusted: false,
        resourceErrorAtMs: null,
        beforeDataState: null,
        beforeSplashHidden: null,
        beforeShellReady: null,
        failedDomAtMs: null,
        failedDataState: null,
        failedShellReady: null,
        failedSplashHidden: null
      };
      globalThis.__firstPaintHandoffProbe = probe;

      document.addEventListener('error', event => {
        if (event.target?.id !== 'app-module' || probe.resourceErrorAtMs !== null) return;
        const splash = document.getElementById('app-loading-splash');
        const body = document.body;
        const eventTimeMs = performance.now();
        probe.resourceErrorTrusted = event.isTrusted === true;
        probe.resourceErrorAtMs = Number.isFinite(eventTimeMs) ? eventTimeMs : null;
        if (!splash || !body) {
          probe.status = 'unavailable';
          probe.reason = 'missing-target';
          return;
        }

        const state = splash.getAttribute('data-state');
        probe.beforeDataState = state === 'loading' || state === 'failed' ? state : state === null ? null : 'other';
        probe.beforeSplashHidden = splash.hidden === true;
        probe.beforeShellReady = body.classList.contains('app-shell-ready');
        if (probe.beforeDataState !== 'loading' || probe.beforeSplashHidden || probe.beforeShellReady) {
          probe.status = 'invalid-precondition';
          probe.reason = 'not-pending';
          return;
        }
        if (typeof MutationObserver !== 'function') {
          probe.status = 'unavailable';
          probe.reason = 'observer-unavailable';
          return;
        }

        let observer;
        try {
          observer = new MutationObserver(mutations => {
            const currentState = splash.getAttribute('data-state');
            const shellReady = body.classList.contains('app-shell-ready');
          const failedStateMutation = mutations.some(mutation => mutation.target === splash
            && mutation.attributeName === 'data-state');
          if (!failedStateMutation || currentState !== 'failed' || !shellReady) return;
          const failedTimeMs = performance.now();
          probe.failedDomAtMs = Number.isFinite(failedTimeMs) ? failedTimeMs : null;
          probe.failedDataState = 'failed';
          probe.failedShellReady = true;
          probe.failedSplashHidden = splash.hidden === true;
          probe.status = 'observed';
          observer.disconnect();
          });
          observer.observe(splash, { attributes: true, attributeFilter: ['data-state'] });
          observer.observe(body, { attributes: true, attributeFilter: ['class'] });
          probe.status = 'observing';
        } catch {
          try { observer?.disconnect(); } catch {}
          probe.status = 'unavailable';
          probe.reason = 'observer-install-failed';
        }
      }, true);
    });

    const navigation = page.goto('/', { waitUntil: 'commit' });
    await moduleRequested;
    await expect(page.locator('#app-loading-splash')).toBeVisible();
    await expect(page.locator('.app-header')).toBeHidden();

    releaseModule();
    await moduleAborted;
    nodeAbortCompletedAtMs = Date.now();
    await navigation;
    // Keep the existing liveness bound: a failed shell remains visible and actionable.
    await expect(page.getByRole('alert')).toContainText('did not finish loading', { timeout: 10_000 });
    nodeAlertObservedAtMs = Date.now();
    browserObservation = await page.evaluate(readHandoffProbe);
    if (!browserObservation || typeof browserObservation !== 'object') {
      browserObservation = { status: 'unavailable', reason: 'probe-read-unavailable' };
    }
    browserHandoffMs = Number.isFinite(browserObservation.resourceErrorAtMs) && Number.isFinite(browserObservation.failedDomAtMs)
      ? browserObservation.failedDomAtMs - browserObservation.resourceErrorAtMs
      : null;

    await expect(page.getByRole('button', { name: 'Reload workspace' })).toBeVisible();
    await expect(page.locator('#app-loading-splash')).toHaveCSS('opacity', '1');
    await expect(page.locator('.app-header')).toBeVisible();

    expect(browserObservation.status).toBe('observed');
    expect(browserObservation.resourceErrorTrusted).toBe(true);
    expect(browserObservation.beforeDataState).toBe('loading');
    expect(browserObservation.beforeSplashHidden).toBe(false);
    expect(browserObservation.beforeShellReady).toBe(false);
    expect(browserObservation.failedDataState).toBe('failed');
    expect(browserObservation.failedShellReady).toBe(true);
    expect(browserObservation.failedSplashHidden).toBe(false);
    expect(Number.isFinite(browserHandoffMs)).toBe(true);
    expect(browserHandoffMs).toBeGreaterThanOrEqual(0);
    // Compare only two timestamps from the same browser-document performance clock. The separate
    // Node route-abort-to-alert elapsed value below is diagnostic and is not this handoff budget.
    expect(browserHandoffMs).toBeLessThan(1400);
  } finally {
    if (!browserObservation) {
      try { browserObservation = await page.evaluate(readHandoffProbe); }
      catch { browserObservation = { status: 'unavailable', reason: 'page-or-context-destroyed' }; }
    }
    if (!browserObservation || typeof browserObservation !== 'object') {
      browserObservation = { status: 'unavailable', reason: 'probe-read-unavailable' };
    }
    const nodeAbortToAlertMs = Number.isFinite(nodeAbortCompletedAtMs) && Number.isFinite(nodeAlertObservedAtMs)
      ? nodeAlertObservedAtMs - nodeAbortCompletedAtMs
      : null;
    const diagnostic = {
      schemaVersion: 1,
      kind: 'first-paint-handoff',
      diagnosticOnly: true,
      qualification: 'not-a-runtime-verdict',
      browserClock: 'performance.now within this document',
      browser: {
        status: browserObservation.status,
        reason: browserObservation.reason || null,
        resourceErrorTrusted: browserObservation.resourceErrorTrusted,
        resourceErrorAtMs: browserObservation.resourceErrorAtMs,
        beforeDataState: browserObservation.beforeDataState,
        beforeSplashHidden: browserObservation.beforeSplashHidden,
        beforeShellReady: browserObservation.beforeShellReady,
        failedDataState: browserObservation.failedDataState,
        failedShellReady: browserObservation.failedShellReady,
        failedSplashHidden: browserObservation.failedSplashHidden,
        failedDomAtMs: browserObservation.failedDomAtMs,
        resourceErrorToFailedDomMs: Number.isFinite(browserHandoffMs) ? browserHandoffMs : null
      },
      nodeClock: 'Node Date.now; separate from browser performance clock',
      node: {
        abortCompletedAtMs: Number.isFinite(nodeAbortCompletedAtMs) ? nodeAbortCompletedAtMs : null,
        alertObservedAtMs: Number.isFinite(nodeAlertObservedAtMs) ? nodeAlertObservedAtMs : null,
        abortToAlertElapsedMs: Number.isFinite(nodeAbortToAlertMs) && nodeAbortToAlertMs >= 0 ? nodeAbortToAlertMs : null
      }
    };
    try {
      await testInfo.attach('boot-state-diagnostic', { body: JSON.stringify(diagnostic), contentType: 'application/json' });
    } catch {}
  }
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
