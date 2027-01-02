'use strict';

const { test, expect } = require('./smoke-server-fixture');
const { setupGhostEditsFixture } = require('./ghost-edits-fixture');

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'mobile', width: 390, height: 844 }
];
const REJECTION = 'No camera frames matched the requested selection. Try another date range before generating again. Existing saved videos are unchanged.';
const RENDER_ERROR = 'Encoder failed while generating this timelapse. Please try again. Existing saved videos are unchanged.';

async function assertStatusPlacement(page, message) {
  const status = page.locator('#timelapse-render-status');
  await expect(status).toHaveCount(1);
  await expect(status).toHaveAttribute('role', 'status');
  await expect(status).toBeVisible();
  await expect(status).toHaveText(message);
  const owners = page.locator('[role="status"]:visible, [role="alert"]:visible, [aria-live="polite"]:visible, [aria-live="assertive"]:visible');
  expect(await owners.filter({ hasText: message.replace(/\.$/, '') }).count()).toBe(1);
  const geometry = await status.evaluate(el => {
    const generate = document.getElementById('btn-generate-timelapse');
    const box = el.getBoundingClientRect();
    const button = generate.getBoundingClientRect();
    const stack = el.parentElement;
    return {
      followsGenerate: generate.nextElementSibling === el,
      beforeProgress: el.nextElementSibling.id === 'timelapse-storage-recovery'
        && el.nextElementSibling.nextElementSibling.id === 'timelapse-progress-container',
      gap: box.top - button.bottom,
      expectedGap: parseFloat(getComputedStyle(stack).rowGap),
      left: box.left, right: box.right,
      stackRight: stack.getBoundingClientRect().right,
      horizontalOverflow: el.scrollWidth > el.clientWidth,
      pageOverflow: document.documentElement.scrollWidth > innerWidth,
      beforePlayer: box.bottom <= document.getElementById('timelapse-player-card').getBoundingClientRect().top
    };
  });
  expect(geometry.followsGenerate).toBe(true);
  expect(geometry.beforeProgress).toBe(true);
  expect(geometry.gap).toBeCloseTo(geometry.expectedGap, 0);
  expect(geometry.left).toBeGreaterThanOrEqual(0);
  expect(geometry.right).toBeLessThanOrEqual(geometry.stackRight + 1);
  expect(geometry.horizontalOverflow).toBe(false);
  expect(geometry.pageOverflow).toBe(false);
  expect(geometry.beforePlayer).toBe(true);
}

test('saved playback retains its announcement owner across idle refresh and reentry', async ({ page }) => {
  await setupGhostEditsFixture(page);
  await page.goto('/?tab=tab-settings&settings=timelapse-capture');
  const select = page.locator('#timelapse-video-select');
  const player = page.locator('#timelapse-player');
  const status = page.locator('#timelapse-playback-status');
  const generation = page.locator('#timelapse-render-status');
  const saved = 'timelapse_2026-10-01.mp4';
  await select.selectOption(saved);
  await expect.poll(() => player.evaluate(el => el.readyState)).toBeGreaterThan(0);
  const src = await player.getAttribute('src');
  const reenter = async (response, message) => {
    const option = await select.locator('option:checked').elementHandle();
    await page.locator('#settings-subpage-chip-data-support').click();
    await page.route('**/api/timelapse/render-status*', route => route.fulfill(response), { times: 1 });
    await page.locator('#settings-subpage-chip-timelapse-capture').click();
    if (!response.status) await page.waitForFunction(el => !el.isConnected, option);
    await expect(generation).toHaveText(message);
    await expect(select).toHaveValue(saved);
    await expect(player).toBeVisible();
    await expect(player).toHaveAttribute('src', src);
    for (const id of ['watch', 'download']) await expect(page.locator(`#link-${id}-timelapse`)).toHaveAttribute('href', src);
    await expect(page.locator('#btn-reload-timelapse')).toBeEnabled();
    await expect(status).toHaveJSProperty('hidden', false);
    await expect(status).toHaveRole('status');
  };
  const idle = { status: 'idle', videoExists: true, videoUrl: '/saved-timelapse.mp4' };
  await reenter({ json: idle }, '');
  await player.dispatchEvent('error');
  await expect(status).toContainText('Video playback failed');
  const failure = await status.evaluateHandle(el => el.firstChild);
  for (const [response, message] of [
    [{ json: idle }, ''],
    [{ json: { ...idle, status: 'error', error: 'Encoder stopped' } }, 'Error: Encoder stopped'],
    [{ json: { ...idle, status: 'cancelled' } }, /Generation cancelled/],
    [{ status: 503, json: {} }, /Render status unavailable/],
    [{ json: idle }, '']
  ]) {
    await reenter(response, message);
    expect(await status.evaluate((el, node) => el.firstChild === node, failure)).toBe(true);
    await expect(status).toBeVisible();
    await expect(status).toContainText('Try Open or Download');
  }
  await status.evaluate(el => { el.hidden = true; });
  const reload = page.locator('#btn-reload-timelapse');
  const loading = Promise.withResolvers();
  await page.route('**/saved-timelapse.mp4*', route => loading.resolve(route), { times: 1 });
  await reload.click();
  const request = await loading.promise;
  await expect(status).toHaveJSProperty('hidden', false);
  await expect(status).toHaveText('');
  await request.abort();
  await expect(status).toContainText('Video playback failed');
  await expect(status).toBeVisible();
  await expect(page.locator('.toast[role="alert"]')).toHaveCount(0);
  await reload.click();
  await expect.poll(() => player.evaluate(el => el.readyState)).toBeGreaterThan(0);
  await expect(status).toHaveText('');
  await player.dispatchEvent('error');
  await select.selectOption('');
  await expect(status).not.toContainText('Video playback failed');
});

for (const viewport of VIEWPORTS) {
  for (const outcome of ['rejection', 'polled-error', 'network']) {
    test(`${outcome} stays directly below Generate with saved video recovery on ${viewport.name}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const { errors, consoleErrors } = await setupGhostEditsFixture(page);
      let renderStarted = false;
      let renderPolls = 0;
      let attempts = 0;
      let releaseRetry;
      const requests = [];
      const priorVideo = { videoExists: true, videoUrl: '/saved-timelapse.mp4' };
      await page.route('**/api/timelapse/render*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        requests.push({ path: url.pathname, terrarium: url.searchParams.get('terrarium'), method: request.method() });
        if (url.pathname === '/api/timelapse/render-status') {
          let status = { status: 'idle', ...priorVideo };
          if (renderStarted) {
            renderPolls += 1;
            status = renderPolls === 1
              ? { status: 'rendering', pct: 25, action: 'Encoding synthetic fixture…' }
              : { status: 'error', error: RENDER_ERROR, ...priorVideo };
          }
          return route.fulfill({ json: status });
        }
        attempts += 1;
        if (attempts > 1) {
          await new Promise(resolve => { releaseRetry = resolve; });
          return route.fulfill({ status: 503, json: { message: 'Retry rejected by controlled fixture.' } });
        }
        if (outcome === 'network') return route.abort('failed');
        if (outcome === 'rejection') return route.fulfill({ status: 400, json: { message: REJECTION } });
        renderStarted = true;
        return route.fulfill({ json: { status: 'started' } });
      });

      await page.goto('/?tab=tab-settings&settings=timelapse-capture');
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      const generate = page.locator('#btn-generate-timelapse');
      const status = page.locator('#timelapse-render-status');
      const player = page.locator('#timelapse-player');
      const saved = page.locator('#timelapse-video-select');
      await expect(page.locator('#timelapse-player-card')).toBeVisible();
      await expect(saved.locator('option')).toHaveCount(2);
      await saved.selectOption('timelapse_2026-10-01.mp4');
      await expect(status).toBeHidden();
      // A hidden live region must not add a second grid gap or leave an empty footer.
      const idleGap = await generate.evaluate(el => ({
        actual: document.getElementById('timelapse-player-card').getBoundingClientRect().top - el.getBoundingClientRect().bottom,
        expected: parseFloat(getComputedStyle(el.parentElement).rowGap),
        footerCount: document.querySelectorAll('.timelapse-status-footer').length
      }));
      expect(idleGap.actual).toBeCloseTo(idleGap.expected, 0);
      expect(idleGap.footerCount).toBe(0);
      const priorSrc = await player.getAttribute('src');
      await generate.click();
      await expect(page.locator('#timelapse-progress-container')).toBeVisible({ visible: outcome === 'polled-error' });
      const message = outcome === 'network' ? 'Error starting timelapse render.'
        : outcome === 'polled-error' ? `Error: ${RENDER_ERROR}` : REJECTION;
      await assertStatusPlacement(page, message);
      if (outcome !== 'polled-error') {
        const toast = page.locator('.toast.error').filter({ hasText: message.replace(/\.$/, '') });
        await expect(toast).toBeVisible();
        await expect(toast).toHaveAttribute('aria-hidden', 'true');
        await expect(player).toHaveAttribute('src', priorSrc);
        await expect(saved).toHaveValue('timelapse_2026-10-01.mp4');
      } else {
        expect(renderPolls).toBeGreaterThanOrEqual(2);
      }
      await expect(generate).toBeEnabled();
      await expect(page.locator('#timelapse-mode')).toBeEnabled();
      await expect(page.locator('#timelapse-progress-container')).toBeHidden();
      await expect(page.locator('#timelapse-player-card')).toBeVisible();

      const screenshot = testInfo.outputPath(`timelapse-${outcome}-${viewport.name}.png`);
      await generate.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      const clip = await generate.evaluate(el => {
        const button = el.getBoundingClientRect();
        const status = document.getElementById('timelapse-render-status').getBoundingClientRect();
        return { x: button.left, y: button.top, width: button.width, height: status.bottom - button.top };
      });
      await page.screenshot({ path: screenshot, clip, animations: 'disabled' });
      await testInfo.attach('action-local-failure', { path: screenshot, contentType: 'image/png' });

      // Hold the real retry request to observe stale error replacement before any response.
      await generate.click();
      try {
        await assertStatusPlacement(page, 'Contacting render server...');
        await expect(status).toHaveCSS('color', await page.locator('.timelapse-intro').evaluate(el => getComputedStyle(el).color));
        expect(releaseRetry).toBeDefined();
      } finally {
        releaseRetry?.();
      }
      await assertStatusPlacement(page, 'Retry rejected by controlled fixture.');
      await expect(generate).toBeEnabled();
      await saved.selectOption('timelapse_2026-10-01.mp4');
      await expect(page.locator('#link-watch-timelapse')).toHaveAttribute('href', /\/saved-timelapse\.mp4/);
      await expect(page.locator('#link-download-timelapse')).toHaveAttribute('href', /\/saved-timelapse\.mp4/);
      await expect(page.locator('#link-download-timelapse')).toHaveAttribute('download', 'timelapse_2026-10-01.mp4');
      await page.locator('.timelapse-speed-btn[data-speed="2"]').click();
      await expect.poll(() => player.evaluate(el => el.playbackRate)).toBe(2);
      await page.locator('#btn-reload-timelapse').click();
      await expect.poll(() => player.evaluate(el => el.readyState)).toBeGreaterThanOrEqual(1);
      await expect(page.locator('#btn-delete-timelapse')).toBeEnabled();
      expect(requests.every(request => request.terrarium === 'example-treebark')).toBe(true);
      expect(requests.filter(request => request.method === 'POST')).toHaveLength(2);
      expect(errors).toEqual([]);
      expect(consoleErrors.filter(error => !error.startsWith('Failed to trigger render:'))).toEqual([]);
      expect(consoleErrors.filter(error => error.startsWith('Failed to trigger render:'))).toHaveLength(outcome === 'network' ? 1 : 0);
    });
  }
}
