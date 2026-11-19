const { expect, test } = require('./smoke-server-fixture');
const { auditRuntimeGuards, setupGhostEditsFixture } = require('./ghost-edits-fixture');

const viewports = [
  { name: 'desktop', width: 1440, height: 1000, previewMode: 'daily-best' },
  { name: 'mobile', width: 390, height: 844, previewMode: 'all' }
];

function captureSelection(page) {
  return page.locator('#timelapse-controls-container').evaluate(el => ({
    selection: [...el.querySelectorAll('input, select')].map(field => [field.id, field.value, field.checked]),
    playback: el.querySelector('video').getAttribute('src'),
    download: el.querySelector('#link-download-timelapse').getAttribute('href'),
    ffmpeg: el.querySelector('#link-ffmpeg-list').getAttribute('href'),
    status: el.querySelector('#timelapse-render-status').textContent
  }));
}

function registerTimelapseQualityCacheCases() {
  for (const { name, width, height, previewMode } of viewports) {
    test(`timelapse quality cache is secondary, scoped and keyboard accessible on ${name}`, async ({ page }, info) => {
      await page.setViewportSize({ width, height });
      const { errors, consoleErrors, mutations } = await setupGhostEditsFixture(page);
      const deletes = [];
      await page.route(url => url.pathname === '/api/timelapse/quality-cache', route => {
        const request = route.request();
        deletes.push([request.method(), new URL(request.url()).searchParams.get('terrarium')]);
        return route.fulfill({ json: { clearedCount: 12 } });
      });
      await page.goto('/?tab=tab-settings&settings=timelapse-capture');
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      await expect(page.locator('#timelapse-player-card')).toBeVisible();
      const panel = page.getByRole('group', { name: 'Photo quality cache' });
      const clear = panel.getByRole('button', { name: 'Clear quality cache' });
      const mode = page.locator('#timelapse-mode');
      await expect(clear).toBeVisible();
      await expect(clear).toHaveAccessibleDescription('After clearing, the next quality-filtered request re-evaluates photos. Original photos and saved videos stay unchanged.');
      await expect(page.locator('#timelapse-settings-section .btn.primary')).toHaveText('Generate Timelapse Video');
      await expect.poll(async () => (await auditRuntimeGuards(page)).hasUnsavedDrafts).toBe(false);
      const capture = state => page.screenshot({ path: info.outputPath(`quality-cache-${name}-${state}.png`), animations: 'disabled', fullPage: state === 'configuration' });

      await clear.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Clear quality cache for Example treebark?', exact: true });
      const confirm = dialog.getByRole('button', { name: 'Clear quality cache' });
      const cancel = dialog.getByRole('button', { name: 'Cancel' });
      await expect(dialog.locator('#system-dialog-message')).toHaveText('');
      await expect(dialog).toHaveAccessibleDescription('');
      await expect(confirm).toHaveClass('btn danger');
      await expect(confirm).toBeFocused();
      expect(deletes).toEqual([]);
      await page.keyboard.press('Tab');
      await expect(cancel).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(clear).toBeFocused();
      expect(await clear.evaluate(el => el.matches(':focus-visible') && parseFloat(getComputedStyle(el).outlineWidth) > 0)).toBe(true);
      expect(deletes).toEqual([]);
      expect((await auditRuntimeGuards(page)).hasUnsavedDrafts).toBe(false);

      await mode.selectOption('all');
      await expect(clear).toBeVisible();
      await mode.selectOption(previewMode);
      const output = page.locator('#timelapse-output');
      await output.focus();
      await output.selectOption('dated');
      await page.locator('.timelapse-range > summary').click();
      await page.locator('#timelapse-start-date').fill('2026-10-01');
      await page.locator('.timelapse-range > summary').click();
      await page.locator('#timelapse-video-select').selectOption('timelapse_2026-10-01.mp4');
      const before = await captureSelection(page);
      const drafts = await auditRuntimeGuards(page);
      expect(drafts.hasUnsavedDrafts).toBe(true);
      expect((await clear.boundingBox()).height).toBeGreaterThanOrEqual(44);
      expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.evaluate(() => window.scrollTo(0, 0));
      await capture('configuration');

      await clear.focus();
      await page.keyboard.press('Space');
      await expect(confirm).toBeFocused();
      await capture('confirmation');
      expect(deletes).toEqual([]);
      await page.keyboard.press('Enter');
      await expect(panel.getByRole('status')).toHaveText('Cleared 12 saved photo quality checks.');
      await expect(clear).toBeFocused();
      await capture('success');
      expect(deletes).toEqual([['DELETE', 'example-treebark']]);
      expect(await captureSelection(page)).toEqual(before);
      expect(await auditRuntimeGuards(page)).toEqual(drafts);
      expect(mutations).toEqual([]);
      expect(errors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    });
  }
}

module.exports = { registerTimelapseQualityCacheCases };
