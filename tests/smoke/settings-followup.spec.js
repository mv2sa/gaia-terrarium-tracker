const { expect, test } = require('./smoke-server-fixture');
const { seedTrendsWorkspace, createSmokePage } = require('./trends-loading-helpers');
const path = require('path');

for (const [name, viewport] of [['desktop', { width: 1440, height: 1000 }], ['mobile', { width: 390, height: 844 }]]) {
  test(`timelapse starts expanded with styled, reachable controls on ${name}`, async ({}, info) => {
    seedTrendsWorkspace();
    const { page, cleanup, consoleErrors } = await createSmokePage(test, info, { viewport });
    const probeRequests = [];
    await page.route('**/api/sensors/latest*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ probe_series: [{ recorded_label: 'upper', name: 'Upper probe' }] }) }));
    page.on('request', request => { if (new URL(request.url()).pathname === '/api/sensors/latest') probeRequests.push(request.url()); });
    await page.route('**/api/sensors/scan*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ channels: [] }) }));
    await page.route('**/api/timelapse/render-status*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'idle', darkEnabled: true, blurEnabled: true, fogEnabled: true, mode: 'daily-best', stabilization: { status: 'bypassed', reason: 'crop_budget_exceeded' }, videoExists: true, videoUrl: '/settings-fixture.mp4', videoStats: { size: 1024, mtime: '2026-09-06T12:00:00Z' } }) }));
    await page.route('**/settings-fixture.mp4*', route => route.fulfill({ contentType: 'video/mp4', path: path.join(__dirname, '..', '..', 'public/demo/arcadia/media/arcadia-timelapse-clip.mp4') }));
    try {
      await page.goto('/?tab=tab-settings&settings=timelapse-capture', { waitUntil: 'networkidle' });
      const section = page.locator('#timelapse-settings-section');
      await expect(section.locator('.settings-section-toggle')).toHaveAttribute('aria-expanded', 'true');
      await expect(section.locator('.timelapse-range')).toHaveAttribute('open', '');
      const stabilize = page.getByRole('switch', { name: 'Stabilize timelapse', exact: true });
      await expect(stabilize).toBeVisible();
      await expect(stabilize).toBeChecked();
      await expect(page.locator('#timelapse-render-status')).toContainText('Original framing used · alignment unavailable. Alignment would crop too much of the image.');
      await expect(stabilize.locator('xpath=ancestor::label')).toHaveScreenshot(`timelapse-stabilization-${name}.png`, { animations: 'disabled' });
      await stabilize.focus();
      await expect(stabilize).toBeFocused();
      expect(await stabilize.evaluate(el => parseFloat(getComputedStyle(el).outlineWidth))).toBeGreaterThan(0);
      await stabilize.press('Space');
      await expect(stabilize).not.toBeChecked();
      expect(await page.evaluate(() => localStorage.getItem('gaia:timelapse-stabilize:smoke-enclosure'))).toBe('false');
      await page.reload({ waitUntil: 'networkidle' });
      await expect(stabilize).not.toBeChecked();
      await expect(page.locator('#toast-container')).not.toContainText('Refresh was blocked');
      await page.locator('#timelapse-mode').selectOption('all');
      await expect(stabilize).toBeVisible();
      await page.locator('#timelapse-mode').selectOption('daily-best');
      for (const id of ['timelapse-mode', 'timelapse-output', 'timelapse-start-date', 'timelapse-end-date', 'timelapse-start-time', 'timelapse-end-time', 'btn-generate-timelapse', 'link-ffmpeg-list']) await expect(page.locator(`#${id}`)).toBeVisible();
      const metrics = await section.evaluate(el => ({
        overflow: document.documentElement.scrollWidth > innerWidth,
        controls: [...el.querySelectorAll('select, .timelapse-range-grid input')].map(input => ({ height: input.getBoundingClientRect().height, color: getComputedStyle(input).color, background: getComputedStyle(input).backgroundColor })),
        toggles: [...el.querySelectorAll('.timelapse-toggle-row')].map(row => ({ display: getComputedStyle(row).display, gap: getComputedStyle(row).gap, border: getComputedStyle(row).borderTopWidth }))
      }));
      expect(metrics.overflow).toBe(false);
      expect(metrics.controls.every(control => control.height >= 44 && control.background !== 'rgba(0, 0, 0, 0)')).toBe(true);
      expect(metrics.toggles.every(toggle => toggle.display === 'flex' && parseFloat(toggle.gap) >= 12 && parseFloat(toggle.border) >= 1)).toBe(true);
      await expect(page.locator('#timelapse-player-card')).toBeVisible();
      await expect(page.locator('#timelapse-video-select')).toBeVisible();
      const videoSelectBox = await page.locator('#timelapse-video-select').boundingBox();
      expect(videoSelectBox.width).toBeGreaterThan(150);
      await expect(page.locator('#btn-generate-timelapse')).toHaveClass(/primary/);
      const media = await section.evaluate(el => {
        const card = el.getBoundingClientRect(), video = el.querySelector('video').getBoundingClientRect(), player = el.querySelector('#timelapse-player-card').getBoundingClientRect(), button = el.querySelector('#btn-generate-timelapse').getBoundingClientRect();
        return { videoWidth: video.width, cardWidth: card.width, videoRight: video.right, cardRight: card.right, gap: player.top - button.bottom };
      });
      expect(media.videoWidth).toBeLessThan(media.cardWidth);
      expect(media.videoRight).toBeLessThanOrEqual(media.cardRight);
      expect(media.gap).toBeGreaterThanOrEqual(16);
      // Scroll the document rather than cropping a tall card behind sticky app chrome.
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: info.outputPath(`timelapse-${name}.png`), fullPage: true, animations: 'disabled' });
      await info.attach(`timelapse-${name}-metrics`, { body: JSON.stringify(metrics), contentType: 'application/json' });
      expect(probeRequests).toEqual([]);
      await page.locator('#settings-subpage-chip-setup-hardware').click();
      await page.locator('#dashboard-config-section .settings-section-toggle').click();
      await expect(page.locator('#dashboard-config-section #temperature-unit')).toBeVisible();
      await expect(page.locator('#overview-reading-probe')).toContainText('Upper probe');
      expect(probeRequests.length).toBeGreaterThan(0);
      expect(probeRequests.every(url => new URL(url).searchParams.get('terrarium') === 'smoke-enclosure')).toBe(true);
      const discovered = probeRequests.length;
      await expect(page.locator('#system-engine-section, .sidebar-logo')).toHaveCount(0);
      await page.locator('#settings-subpage-chip-timelapse-capture').click();
      await expect(section.locator('.settings-section-toggle')).toHaveAttribute('aria-expanded', 'true');
      expect(consoleErrors).toEqual([]);
      expect(probeRequests).toHaveLength(discovered);
    } finally { await cleanup(); }
  });
}

// U2: the cancel button must occupy the same action-stack column as Generate and the FFmpeg link.
for (const [name, viewport] of [['desktop', { width: 1440, height: 1000 }], ['mobile', { width: 390, height: 844 }]]) {
  test(`timelapse cancel button matches the action stack width on ${name}`, async ({}, info) => {
    seedTrendsWorkspace();
    const { page, cleanup, consoleErrors } = await createSmokePage(test, info, { viewport });
    await page.route('**/api/sensors/scan*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ channels: [] }) }));
    await page.route('**/api/timelapse/render-status*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'rendering', pct: 45, action: 'Encoding video with FFmpeg…', elapsedMs: 12000, darkEnabled: true, blurEnabled: true, fogEnabled: true, mode: 'daily-best', stabilization: { status: 'pending', enabled: true }, videoExists: false }) }));
    try {
      await page.goto('/?tab=tab-settings&settings=timelapse-capture', { waitUntil: 'networkidle' });
      const progress = page.locator('#timelapse-progress-container');
      const cancel = page.locator('#btn-cancel-timelapse');
      await expect(progress).toBeVisible();
      await expect(cancel).toBeVisible();
      await expect(page.locator('#timelapse-stabilize')).toBeDisabled();
      await expect(page.locator('#timelapse-controls-container')).toHaveAttribute('aria-busy', 'true');
      await expect(page.locator('#timelapse-render-status')).toHaveText('Aligning frames…');
      const metrics = await page.evaluate(() => {
        const box = id => {
          const rect = document.getElementById(id).getBoundingClientRect();
          return { left: rect.left, width: rect.width, height: rect.height };
        };
        return {
          generate: box('btn-generate-timelapse'),
          ffmpeg: box('link-ffmpeg-list'),
          cancel: box('btn-cancel-timelapse'),
          overflow: document.documentElement.scrollWidth > innerWidth
        };
      });
      expect(metrics.overflow, `${name} overflow`).toBe(false);
      expect(metrics.cancel.height, `${name} cancel touch target`).toBeGreaterThanOrEqual(44);
      // Same grid column as the other stack actions; 0.5px covers sub-pixel grid rounding.
      expect(metrics.cancel.left, `${name} cancel left`).toBeCloseTo(metrics.generate.left, 0);
      expect(metrics.cancel.width, `${name} cancel width`).toBeCloseTo(metrics.generate.width, 0);
      expect(metrics.ffmpeg.left, `${name} ffmpeg left`).toBeCloseTo(metrics.generate.left, 0);
      expect(metrics.ffmpeg.width, `${name} ffmpeg width`).toBeCloseTo(metrics.generate.width, 0);
      await info.attach(`timelapse-cancel-${name}-metrics`, { body: JSON.stringify(metrics), contentType: 'application/json' });
      expect(consoleErrors).toEqual([]);
    } finally { await cleanup(); }
  });
}
