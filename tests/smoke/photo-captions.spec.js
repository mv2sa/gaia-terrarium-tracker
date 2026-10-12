const { expect, test } = require('./smoke-server-fixture');
const { seedTrendsWorkspace, createSmokePage } = require('./trends-loading-helpers');

for (const [name, viewport] of [['desktop', { width: 1440, height: 1000 }], ['mobile', { width: 390, height: 844 }]]) {
  test(`original photo captions remain readable and accessible on ${name}`, async ({}, info) => {
    seedTrendsWorkspace();
    const { page, cleanup, consoleErrors } = await createSmokePage(test, info, { viewport });
    const image = '/assets/brand/gaia-full.svg';
    await page.route('**/api/timeline?*', route => {
      const params = new URL(route.request().url()).searchParams;
      const items = [
        { id: 'camera', type: 'camera', date: '2026-09-06', time: { at: '2026-09-06T14:05:09Z', basis: 'captured_at' } },
        { id: 'note', type: 'note', date: '2026-09-06', time: { at: '2026-09-06T15:00:00Z', basis: 'recorded_at' }, note: 'Manual keeper note stays unchanged.' },
        { id: 'upload-1', type: 'upload', date: '2026-09-06', filename: 'uploaded_2026-09-06T14-05-09_keeper-photo-original.jpg', captured_at: '2026-09-06T14:05:09Z', uploaded_at: '2026-09-07T09:30:00Z' },
        { id: 'upload-2', type: 'upload', date: null, filename: 'capture-time-not-recorded.jpg', captured_at: null, uploaded_at: '2026-09-07T09:30:00Z' }
      ].filter(item => params.get('types').split(',').includes(item.type)).map(item => ({ ...item, media: { thumbnail_url: image, original_url: image } }));
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ terrarium_id: params.get('terrarium'), timezone: 'UTC', items, sources: { camera: { status: 'available' }, upload: { status: 'available' }, note: { status: 'available' } }, next_cursor: null }) });
    });
    try {
      await page.goto('/?tab=tab-timeline&date=2026-09-06', { waitUntil: 'networkidle' });
      const camera = page.locator('.timeline-entry-camera').first();
      await expect(camera.locator('img')).toBeVisible();
      await expect(camera.locator('.timeline-entry-header')).toContainText('2026');
      await expect(camera.locator('.photo-caption-date')).toContainText('2:05');
      await expect(camera.locator('.photo-caption-meta').first()).toContainText('Captured');
      await expect(camera.locator('h3')).toHaveCount(0);
      await expect(camera.locator('time')).toHaveAttribute('datetime', '2026-09-06T14:05:09Z');
      await expect(camera.locator('[data-evidence-original]')).toHaveAccessibleName(/Open photo: Camera photo/);
      await expect(camera.locator('[data-evidence-original]')).toHaveAttribute('data-caption', /Captured/);
      await camera.scrollIntoViewIfNeeded();
      await camera.screenshot({ path: info.outputPath(`camera-caption-${name}.png`) });
      await page.locator('[data-timeline-type="camera"]').click();
      await page.locator('[data-timeline-type="note"]').click();
      const uploads = page.locator('#timeline-list');
      await expect(uploads.locator('img').first()).toBeVisible();
      await expect(uploads.locator('.timeline-entry-upload').first()).toContainText('Uploaded');
      await expect(uploads.locator('.timeline-entry-upload').nth(1)).toContainText('Capture time unavailable');
      await expect(uploads.locator('.timeline-entry-upload').nth(1)).toContainText('Needs timestamp review');
      const photo = uploads.locator('[data-evidence-original]').first();
      await expect(photo).toHaveAccessibleName(/Open photo: Uploads photo/);
      await expect(photo).toHaveAttribute('data-caption', /Captured.*Uploaded/);
      await photo.click();
      await expect(page.locator('#lightbox-caption')).toContainText('Uploaded');
      await page.locator('#close-lightbox').click();
      expect(await uploads.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await uploads.screenshot({ path: info.outputPath(`upload-captions-${name}.png`) });
      console.log('PHOTO_CAPTION_DOM', JSON.stringify(await page.locator('.timeline-entry-upload').first().evaluate(card => ({ text: card.textContent, caption: getComputedStyle(card.querySelector('.timeline-photo-copy')).fontSize, width: card.clientWidth, scrollWidth: card.scrollWidth }))));
      expect(consoleErrors).toEqual([]);
    } finally { await cleanup(); }
  });
}
