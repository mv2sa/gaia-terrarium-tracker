const { expect, test } = require('@playwright/test');
const { createHash } = require('crypto');
const { expectVisualComparison } = require('../visual-comparison-helper');

// Arcadia evidence and the reviewed captions use America/Los_Angeles (see
// lib/arcadia/materialize-workspace.js). Do not inherit the runner's timezone:
// UTC moves the evening note into the next day's Night bucket, ahead of the
// camera grid, and changes both the first-card capture target and caption text.
test.use({ timezoneId: 'America/Los_Angeles', locale: 'en-US' });

async function authenticateAndProvision(page, anchorDate) {
  const setup = await page.request.post('/api/auth/setup', {
    data: {
      setupToken: 'arcadia-browser-token',
      username: 'ArcadiaEvaluator',
      email: 'arcadia@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    }
  });
  expect(setup.ok() || setup.status() === 409).toBeTruthy();
  const login = await page.request.post('/api/auth/login', {
    data: { email: 'arcadia@example.com', password: 'long-enough-password' }
  });
  expect(login.ok()).toBeTruthy();
  const provision = await page.request.post('/api/demo/reset', {
    data: { anchorDate }
  });
  expect(provision.ok()).toBeTruthy();
  return provision.json();
}

async function openTab(page, tabId) {
  await page.locator(`.tab-btn[data-tab="${tabId}"]`).click();
  await expect(page.locator(`#${tabId}`)).toHaveClass(/active/);
}

async function waitForStableBounds(locator, { samples = 4, tolerance = 0.25 } = {}) {
  await locator.evaluate(async (element, options) => {
    const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const bounds = () => {
      const rect = element.getBoundingClientRect();
      return [rect.top, rect.left, rect.width, rect.height];
    };
    let previous = bounds();
    let stableSamples = 0;
    let remainingSamples = 120;
    while (stableSamples < options.samples) {
      if (remainingSamples-- === 0) throw new Error('Element bounds did not settle before capture');
      await nextFrame();
      const current = bounds();
      const stable = current.every((value, index) => Math.abs(value - previous[index]) <= options.tolerance);
      stableSamples = stable ? stableSamples + 1 : 0;
      previous = current;
    }
  }, { samples, tolerance });
}

async function waitForTrendsLayout(page, sensorTrends) {
  const chartIds = ['chart-sensor-temp', 'chart-sensor-humidity', 'chart-sensor-gradient'];
  await page.waitForFunction(ids => ids.every(id => {
    const canvas = document.getElementById(id);
    const chart = window.Chart?.getChart?.(canvas);
    return chart && !chart.destroyed && chart.width > 0 && chart.height > 0 &&
      canvas.closest('.trend-chart-card')?.querySelector('.chart-series-controls');
  }), chartIds);
  await expect(page.locator('#sensor-trends-meta')).toContainText('usable rows');
  await expect(page.locator('#sensor-insights-grid .sensor-insight-card').first()).toBeVisible();
  await waitForStableBounds(sensorTrends);
}

async function captureViewport(page, target, snapshotName, { pinBelowHeader = false } = {}) {
  await waitForStableBounds(target);
  const layout = await target.evaluate(async (element, intendedGap) => {
    const header = document.querySelector('.app-header');
    const navigation = document.querySelector('.control-panel');
    const stickyNavigation = navigation && getComputedStyle(navigation).position === 'sticky';
    const headerBottom = stickyNavigation
      ? Math.max(header?.getBoundingClientRect().bottom || 0, parseFloat(getComputedStyle(navigation).top) + navigation.getBoundingClientRect().height)
      : header?.getBoundingClientRect().bottom || 0;
    const before = element.getBoundingClientRect();
    window.scrollBy(0, before.top - headerBottom - intendedGap);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const targetRect = element.getBoundingClientRect();
    const ribbonRect = document.querySelector('.demo-mode-ribbon')?.getBoundingClientRect();
    return {
      headerBottom,
      targetTop: targetRect.top,
      targetBottom: targetRect.bottom,
      ribbonTop: ribbonRect?.top ?? 0,
      ribbonBottom: ribbonRect?.bottom ?? 0
    };
  }, 16);
  if (pinBelowHeader) {
    expect(layout.targetTop).toBeCloseTo(layout.headerBottom + 16, 0);
  } else {
    expect(layout.targetTop).toBeGreaterThanOrEqual(layout.headerBottom + 15);
  }
  expect(layout.ribbonBottom <= layout.targetTop || layout.ribbonTop >= layout.targetBottom).toBeTruthy();
  // Absorb environment-specific sub-pixel font anti-aliasing (issue #351): the committed baselines are captured in
  // the canonical CI render environment, but on other machines the SAME byte-identical report/observation/trends/
  // residents content drifts ~1% of pixels purely from font AA (no content or layout change). Raise the differing-
  // pixel ratio tolerance from 0.005 to 0.02 (still ~2x under the observed drift) so low-amplitude AA noise is
  // ignored while a real content/layout/colour regression (which shifts far more than this focused element capture)
  // still fails. Local regeneration remains prohibited except for the user's
  // one-time EX03 approval on 2026-09-07 and fresh review-polish approval on
  // 2026-09-07: ONLY arcadia-observation desktop/mobile (image actions and concise
  // timestamps). Issue #829 additionally approves residents desktop/mobile for moving Archive
  // below Weight history. Owner-approved #971 theme accents on 2026-10-20 additionally
  // permit observation/residents desktop/mobile refreshes; Reports/Trends remain unchanged.
  // This is not permission to regenerate other snapshots locally.
  // captured on prepared Linux x64, Node 22.22.1, Playwright 1.61.1 / Chromium 1228,
   // en-US, America/Los_Angeles. Trends retain their canonical CI images.
   // #1027 additionally approves all six desktop/mobile captures for the larger responsive
   // header and its below-header positioning only; chart/data content and tolerances stay unchanged.
   // 2026-12-09 owner-authorized Cloud Forest real-media & Abronia graminea refresh updates
   // arcadia-{observation,trends,residents}-{desktop,mobile} for fixed camera media, montane targets, and species copy.
  await expectVisualComparison.soft(page, 'visual:arcadia-browser:dashboard', snapshotName, {
    animations: 'disabled',
    maxDiffPixelRatio: 0.02
  });
}

for (const [name, viewport] of [
  ['desktop', { width: 1440, height: 1000 }],
  ['mobile', { width: 390, height: 844 }]
]) {
  test(`@visual Arcadia populated dashboard ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    const anchorDate = name === 'desktop' ? '2026-07-17' : '2026-07-13';
    const workspace = await authenticateAndProvision(page, anchorDate);
    const historyResponse = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/timeline' && url.searchParams.get('start') === workspace.anchorDate &&
        url.searchParams.get('terrarium') === 'demo-arcadia' && response.status() === 200;
    });
    await page.goto(`/?terrarium=demo-arcadia&date=${workspace.anchorDate}`, { waitUntil: 'networkidle' });

    await openTab(page, 'tab-timeline');
    const history = (await (await historyResponse).json()).items;
    const notes = history.filter(row => row.type === 'note');
    expect(notes.length).toBeGreaterThan(0);
    expect(history.length).toBeGreaterThan(notes.length);
    // Timezone determinism must not be achieved by hiding notes or dropping frames.
    await expect(page.locator('#timeline-list .timeline-entry-camera')).toHaveCount(history.filter(row => row.type === 'camera').length);
    await expect(page.locator('#timeline-list .timeline-entry-upload')).toHaveCount(history.filter(row => row.type === 'upload').length);
    await expect(page.locator('#timeline-list .raw-note-text')).toHaveCount(notes.length);
    for (const note of notes) await expect(page.locator('#timeline-list .raw-note-text', { hasText: note.note })).toBeVisible();
    const observation = page.locator('#timeline-list .timeline-entry').first();
    await expect(observation).toBeVisible();
    const firstImage = observation.locator('img');
    await expect(firstImage).toHaveJSProperty('complete', true);
    await expect.poll(() => firstImage.evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
    const original = await page.request.get(history[0].media.original_url);
    expect(original.status()).toBe(200);
    const captureIdentity = {
      viewport: name,
      // The scope suffix must change on reset; source identity/order must not.
      firstSources: history.slice(0, 3).map(item => item.id.split(':').slice(0, 2).join(':')),
      firstOriginalSha256: createHash('sha256').update(await original.body()).digest('hex'),
      counts: { camera: history.filter(row => row.type === 'camera').length,
        upload: history.filter(row => row.type === 'upload').length, note: notes.length }
    };
    console.log('ARCADIA_TIMELINE_CAPTURE', JSON.stringify(captureIdentity));
    await test.info().attach('timeline-capture-identity', { body: JSON.stringify(captureIdentity), contentType: 'application/json' });
    // The photo is now a button: neutralize pointer hover before scrolling/capture
    // rather than recording an accidental highlighted image border on mobile.
    await page.mouse.move(0, 0);
    await captureViewport(page, observation, `arcadia-observation-${name}.png`);
    const reviewPath = test.info().outputPath(`observation-${name}-review.png`);
    await page.screenshot({ path: reviewPath, animations: 'disabled' });
    await test.info().attach(`observation-${name}-review`, { path: reviewPath, contentType: 'image/png' });

    await openTab(page, 'tab-trends');
    const sensorTrends = page.locator('#sensor-trends-card');
    await expect(sensorTrends).toBeVisible();
    await waitForTrendsLayout(page, sensorTrends);
    await captureViewport(page, sensorTrends, `arcadia-trends-${name}.png`, { pinBelowHeader: name === 'desktop' });

    await openTab(page, 'tab-settings');
    await page.locator('#settings-subpage-chip-residents-care').click();
    const residents = page.locator('#settings-residents-section');
    await expect(residents.locator('[data-resident-field="name"]')).toHaveValue('Godofredo');
    await captureViewport(page, residents, `arcadia-residents-${name}.png`);
  });
}
