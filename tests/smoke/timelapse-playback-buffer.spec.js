'use strict';

const path = require('path');
const { test, expect } = require('./smoke-server-fixture');
const { setupGhostEditsFixture } = require('./ghost-edits-fixture');

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: '390', width: 390, height: 844 }
];
const CLIP = path.resolve(__dirname, '../../public/demo/arcadia/media/arcadia-timelapse-clip.mp4');

async function settleTextLayout(page) {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

for (const viewport of VIEWPORTS) {
  test(`Default saved-video playback buffers without an experimental switch at ${viewport.name}`, async ({ page }, info) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const { errors, consoleErrors } = await setupGhostEditsFixture(page);
    const videoUrl = '/synthetic-timelapse.mp4';
    await page.route('**/api/timelapse/render-status*', route => route.fulfill({
      json: { status: 'idle', videoExists: true, videoUrl }
    }));
    await page.route('**/api/timelapse/videos*', route => route.fulfill({ json: { videos: [] } }));
    await page.route(`**${videoUrl}*`, route => route.fulfill({ path: CLIP, contentType: 'video/mp4' }));

    await page.goto('/?tab=tab-settings&settings=timelapse-capture', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    const card = page.locator('#timelapse-player-card');
    const player = page.locator('#timelapse-player');
    const status = page.locator('#timelapse-playback-buffer-status');
    await expect(card).toBeVisible();
    await expect(player).toHaveAttribute('controls', '');
    await expect(player).toHaveAttribute('preload', 'metadata');
    await expect(card.locator('.experimental-badge')).toHaveCount(0);
    await expect(page.locator('#timelapse-playback-buffer')).toHaveCount(0);
    await expect(status).toHaveCount(1);
    await expect(status).toHaveAttribute('role', 'status');
    await expect(status).toHaveAttribute('aria-live', 'polite');
    await expect(status).toHaveAttribute('aria-atomic', 'true');
    await expect(status).toBeEmpty();
    await expect(status).toHaveClass(/visually-hidden/);

    const restingGeometry = await card.evaluate(el => {
      const details = el.querySelector('.timelapse-player-details').getBoundingClientRect();
      const coverage = document.getElementById('timelapse-source-coverage').getBoundingClientRect();
      return {
        gap: coverage.top - details.bottom,
        expectedGap: parseFloat(getComputedStyle(el).rowGap),
        pageOverflow: document.documentElement.scrollWidth > innerWidth
      };
    });
    expect(restingGeometry.gap).toBeCloseTo(restingGeometry.expectedGap, 0);
    expect(restingGeometry.pageOverflow).toBe(false);

    // Deterministic media-state seam: proves the native Play hold, live status, and resumption.
    await player.evaluate(video => {
      let paused = false;
      let ranges = [];
      let replayCalls = 0;
      window.__bufferProbe = {
        setRanges(next) { ranges = next; video.dispatchEvent(new Event('progress')); },
        getReplayCalls: () => replayCalls
      };
      Object.defineProperties(video, {
        paused: { configurable: true, get: () => paused },
        buffered: { configurable: true, get: () => ({ length: ranges.length, start: i => ranges[i][0], end: i => ranges[i][1] }) },
        duration: { configurable: true, get: () => 30 },
        currentTime: { configurable: true, get: () => 0 },
        seeking: { configurable: true, get: () => false },
        error: { configurable: true, get: () => null },
        pause: { configurable: true, value: () => { paused = true; video.dispatchEvent(new Event('pause')); } },
        play: { configurable: true, value: () => { replayCalls++; paused = false; video.dispatchEvent(new Event('play')); return Promise.resolve(); } }
      });
      video.dispatchEvent(new Event('play'));
    });

    await expect(player).toHaveJSProperty('paused', true);
    await expect(player).toHaveAttribute('preload', 'auto');
    await expect(status).not.toHaveClass(/visually-hidden/);
    await expect(status).toBeVisible();
    await expect(status).toHaveText('Buffering video…');

    const activeGeometry = await card.evaluate(el => {
      const videoBox = document.getElementById('timelapse-player').getBoundingClientRect();
      const statusBox = document.getElementById('timelapse-playback-buffer-status').getBoundingClientRect();
      return {
        belowVideo: statusBox.top >= videoBox.bottom,
        withinCard: statusBox.right <= el.getBoundingClientRect().right + 1,
        pageOverflow: document.documentElement.scrollWidth > innerWidth
      };
    });
    expect(activeGeometry).toEqual({ belowVideo: true, withinCard: true, pageOverflow: false });

    // Prove progress-driven resumption before any screenshot work so the 7-second deadline cannot mask it.
    expect(await page.evaluate(() => window.__bufferProbe.getReplayCalls())).toBe(0);
    await page.evaluate(() => { window.__bufferProbe.setRanges([[0, 3]]); });
    await expect.poll(() => page.evaluate(() => window.__bufferProbe.getReplayCalls())).toBe(1);
    await expect(player).toHaveJSProperty('paused', false);
    await expect(player).toHaveAttribute('preload', 'metadata');
    await expect(status).toBeEmpty();
    await expect(status).toHaveClass(/visually-hidden/);

    // Trigger a fresh buffering hold for 200%-text reflow verification and Reload cancellation.
    await page.evaluate(() => {
      window.__bufferProbe.setRanges([]);
      const video = document.getElementById('timelapse-player');
      video.dispatchEvent(new Event('play'));
    });
    await expect(status).toHaveText('Buffering video…');
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await settleTextLayout(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await card.screenshot({ path: info.outputPath(`timelapse-buffer-${viewport.name}-200pct-buffering.png`), animations: 'disabled' });
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await page.locator('#btn-reload-timelapse').click();
    await expect(status).toBeEmpty();
    await expect(status).toHaveClass(/visually-hidden/);
    await expect(player).toHaveAttribute('preload', 'metadata');

    expect(errors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
}

test('Default saved-video playback buffers for an Owner in Demo Mode without reading experimental flags', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { errors, consoleErrors } = await setupGhostEditsFixture(page, {
    authStatus: { enabled: true, authenticated: true, user: { id: 'demo-owner', role: 'owner' } }
  });
  const experimentalCalls = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/experimental-features') experimentalCalls.push(request.method());
  });
  const videoUrl = '/synthetic-demo-timelapse.mp4';
  await page.route('**/api/demo/status*', route => route.fulfill({
    json: { provisioned: true, expired: false, oversized: false, terrariumId: 'demo-synthetic' }
  }));
  await page.route('**/api/terrariums*', route => route.fulfill({
    json: {
      scope: 'demo',
      default_terrarium: 'demo-synthetic',
      terrariums: [{ id: 'demo-synthetic', name: 'Demo enclosure', theme: 'treebark', icon: '🌿', has_camera: true, has_sensors: true }]
    }
  }));
  await page.route('**/api/timelapse/render-status*', route => route.fulfill({
    json: { status: 'idle', videoExists: true, videoUrl }
  }));
  await page.route('**/api/timelapse/videos*', route => route.fulfill({ json: { videos: [] } }));
  await page.route(`**${videoUrl}*`, route => route.fulfill({ path: CLIP, contentType: 'video/mp4' }));

  await page.goto('/?tab=tab-settings&settings=timelapse-capture', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const player = page.locator('#timelapse-player');
  const status = page.locator('#timelapse-playback-buffer-status');
  await expect(page.locator('#timelapse-player-card')).toBeVisible();

  await player.evaluate(video => {
    let paused = false;
    Object.defineProperties(video, {
      paused: { configurable: true, get: () => paused },
      buffered: { configurable: true, get: () => ({ length: 0 }) },
      duration: { configurable: true, get: () => 20 },
      currentTime: { configurable: true, get: () => 0 },
      seeking: { configurable: true, get: () => false },
      error: { configurable: true, get: () => null },
      pause: { configurable: true, value: () => { paused = true; video.dispatchEvent(new Event('pause')); } }
    });
    video.dispatchEvent(new Event('play'));
  });

  await expect(player).toHaveJSProperty('paused', true);
  await expect(player).toHaveAttribute('preload', 'auto');
  await expect(status).toHaveText('Buffering video…');
  await expect(status).not.toHaveClass(/visually-hidden/);
  expect(experimentalCalls).toEqual([]);
  expect(errors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
