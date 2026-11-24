const fs = require('fs');
const path = require('path');
const { expect, test } = require('./smoke-server-fixture');

const stamp = '2026-07-10T12:00:00Z';
const enclosure = { id: 'example-live', name: 'Example live enclosure', icon: '🦎', theme: 'tropical', has_camera: true, has_live_camera: true, has_sensors: true };
const media = { id: 'fixture', thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' };
// A real, decodable image stands in for a camera frame; the client only cares that the response
// is OK and carries bytes, and the server-side JPEG validation already owns format truth.
const liveFrame = fs.readFileSync(path.join(__dirname, '..', '..', 'public/assets/brand/gaia-compact.svg'));

function overviewPayload(snapshotMedia = media, { enclosureName = enclosure.name, cameraStatus = 'available' } = {}) {
  return {
    scope: 'installation',
    checked_at: stamp,
    timezone: 'UTC',
    next_cursor: null,
    items: [{
      terrarium: { ...enclosure, name: enclosureName },
      sensors: { status: 'available', source: 'pi', checked_at: stamp, live_basis: 'live', observed_at: stamp, probes: [{ series_id: 'upper', recorded_label: 'upper', label: 'Upper ledge', purpose: 'Canopy', observed_at: stamp, timestamp_basis: 'source_payload', freshness: 'fresh', temperature_c: 28, humidity_pct: 67 }] },
      targets: { status: 'available', source: 'saved_baseline', values: {} },
      camera: { status: cameraStatus, source: 'pi', checked_at: stamp, source_time: stamp, timestamp_basis: 'filesystem_mtime', freshness: 'fresh', media: snapshotMedia }
    }]
  };
}

async function installFixture(page, { liveMode = 'ok', snapshotMode, enclosureName, cameraStatus } = {}) {
  const errors = [];
  const liveRequests = [];
  const originalRequests = [];
  let releaseSnapshot;
  let releaseLive;
  const snapshotGate = snapshotMode === 'delayed' ? new Promise(resolve => { releaseSnapshot = resolve; }) : null;
  const liveGate = liveMode === 'pending' ? new Promise(resolve => { releaseLive = resolve; }) : null;
  const snapshotMedia = snapshotMode ? { thumbnail_url: '/__test/overview-preview.svg', original_url: '/__test/overview-original.svg' } : media;
  page.on('pageerror', error => errors.push(error.message));
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: Buffer.alloc(0) }));
  if (snapshotMode) {
    await page.route('**/__test/overview-preview.svg', async route => {
      if (snapshotGate) await snapshotGate;
      return route.fulfill({ status: snapshotMode === 'error' ? 404 : 200, contentType: 'image/svg+xml', body: snapshotMode === 'error' ? '' : liveFrame });
    });
    await page.route('**/__test/overview-original.svg', route => {
      originalRequests.push(route.request().url());
      return route.fulfill({ contentType: 'image/svg+xml', body: liveFrame });
    });
  }
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (/^\/api\/cameras\/[^/]+\/live$/.test(url.pathname)) {
      liveRequests.push(url.href);
      if (liveGate) await liveGate;
      if (liveMode === 'error') return json({ code: 'CAMERA_PIN_NOT_CONFIGURED', status: 'unavailable' }, 424);
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: liveFrame });
    }
    if (url.pathname === '/api/auth/status') return json({ enabled: false, authenticated: false, configured: false, role: 'owner' });
    if (url.pathname === '/api/demo/status') return json({ provisioned: false, terrariumId: enclosure.id });
    if (url.pathname === '/api/terrariums') return json({ scope: 'real', default_terrarium: enclosure.id, terrariums: [enclosure] });
    if (url.pathname === '/api/config') return json({ temperatureUnit: 'c' });
    if (url.pathname === '/api/sensors/map') return json({ probes: [] });
    if (url.pathname === '/api/sensors/latest') return json({ contract_version: 'sensor-telemetry-v2', probe_series: [{ recorded_label: 'upper', name: 'Upper ledge' }] });
    if (url.pathname === '/api/setup-checks') return json({ live_checks_performed: true, overall_status: 'ok', global_checks: [], terrariums: [] });
    if (url.pathname === '/api/onboarding-checklist') return json({ summary: { status: 'complete', complete: 1, total: 1 }, items: [{ id: 'done', complete: true, status: 'complete' }] });
    if (url.pathname === '/api/caretaker-note') return json({ note: '' });
    if (url.pathname === '/api/overview') return json(overviewPayload(snapshotMedia, { enclosureName, cameraStatus }));
    return json({});
  });
  return { errors, liveRequests, originalRequests, releaseSnapshot: () => releaseSnapshot?.(), releaseLive: () => releaseLive?.() };
}

for (const width of [320, 390, 820, 1280]) {
  test(`Overview camera is first, play is centered and keyboard focus follows unobscured live controls at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const fixture = await installFixture(page);
    await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    const card = page.locator('.overview-card').first(), toggle = card.locator('[data-overview-live]');
    await expect(card.locator('.overview-card-body > section').first()).toHaveClass('overview-camera');
    await expect(card.locator('[data-overview-preview-state]')).toHaveAttribute('data-overview-preview-state', 'ready');
    await expect(card.getByText('Go live', { exact: true })).toHaveCount(0);
    await expect(card.locator('.overview-camera details')).toHaveCount(0);
    await expect(card.getByText('Photo details', { exact: true })).toHaveCount(0);
    await expect(card.locator('.overview-live-controls')).toHaveCount(0);
    await expect(toggle.locator('.ph-play')).toBeVisible();
    await expect(toggle).toHaveAccessibleName('Play live view for Example live enclosure');
    const idle = await card.evaluate(el => {
      const box = selector => el.querySelector(selector).getBoundingClientRect().toJSON();
      return { media: box('.overview-camera-media'), play: box('[data-overview-live]'), camera: box('.overview-camera'), sensors: box('.overview-sensors'), heading: box('.overview-camera-heading'), card: el.getBoundingClientRect().toJSON(), nested: !!el.querySelector('.evidence-image-button [data-overview-live]') };
    });
    expect(idle.nested).toBe(false);
    expect(Math.abs(idle.play.x + idle.play.width / 2 - idle.media.x - idle.media.width / 2)).toBeLessThanOrEqual(1);
    expect(Math.abs(idle.play.y + idle.play.height / 2 - idle.media.y - idle.media.height / 2)).toBeLessThanOrEqual(1);
    expect(idle.play.width).toBeGreaterThanOrEqual(44); expect(idle.play.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(idle.media.width / idle.media.height - 1.6)).toBeLessThan(0.01);
    if (width >= 700) expect(idle.camera.right).toBeLessThanOrEqual(idle.sensors.left);
    else expect(idle.camera.bottom).toBeLessThanOrEqual(idle.sensors.top);
    if ([390, 1280].includes(width)) await page.screenshot({ path: testInfo.outputPath(`heading-overview-camera-${width}-idle.png`), fullPage: true });
    // Both photo paths remain separate from play, including when a pointer hits its image area.
    const photo = card.locator('[data-overview-snapshot-frame] .evidence-image-button');
    await expect(photo).toHaveAccessibleName(/File modified/);
    await expect(photo).toHaveAttribute('data-caption', /File modified/);
    await photo.click({ position: { x: 12, y: 12 } });
    await expect(page.locator('#lightbox')).toBeVisible();
    expect(fixture.liveRequests).toEqual([]);
    await page.keyboard.press('Escape');
    await photo.focus(); await page.keyboard.press('Enter');
    await expect(page.locator('#lightbox')).toBeVisible();
    expect(fixture.liveRequests).toEqual([]);
    await page.keyboard.press('Escape');
    for (const key of ['Enter', 'Space']) {
      await toggle.focus(); await page.keyboard.press(key);
      await expect(card.locator('[data-overview-live-badge]')).toBeVisible();
      await expect(toggle).toBeFocused();
      await expect(toggle).toHaveText('Stop');
      await expect(toggle).toHaveAccessibleName('Stop live view for Example live enclosure');
      await expect(card.locator('.overview-camera-media [data-overview-live]')).toHaveCount(0);
      await expect(page.locator('#lightbox')).toBeHidden();
      expect(await toggle.evaluate(el => getComputedStyle(el).outlineStyle)).not.toBe('none');
      const active = await card.evaluate(el => {
        const media = el.querySelector('.overview-camera-media').getBoundingClientRect();
        const button = el.querySelector('[data-overview-live]');
        const stop = button.getBoundingClientRect(), style = getComputedStyle(button);
        const row = el.querySelector('.overview-live-bar').getBoundingClientRect();
        const badge = el.querySelector('[data-overview-live-badge]');
        return { mediaHeight: media.height, mediaTop: media.top, stopBottom: stop.bottom, stopHeight: stop.height, stopWidth: stop.width, headingHeight: el.querySelector('.overview-camera-heading').getBoundingClientRect().height, rowHeight: row.height, badgeBorder: getComputedStyle(badge).borderTopWidth, stopColor: style.color, stopWeight: style.fontWeight, stopBackground: style.backgroundColor, stopBorder: style.borderTopWidth, tag: button.tagName, icons: button.querySelectorAll('.icon').length };
      });
      await expect(card.locator('.overview-camera-heading [data-overview-live]')).toHaveCount(1);
      expect(active.stopBottom).toBeLessThanOrEqual(active.mediaTop);
      expect(active.stopHeight).toBeGreaterThanOrEqual(44);
      expect(active.stopWidth).toBeGreaterThanOrEqual(44);
      expect(active.headingHeight).toBe(idle.heading.height);
      expect(active.rowHeight).toBe(44);
      expect(active.badgeBorder).toBe('0px');
      expect(active.stopColor).toBe('rgb(255, 23, 68)');
      expect(active.stopWeight).toBe('700');
      expect(active.stopBackground).toBe('rgba(0, 0, 0, 0)');
      expect(active.stopBorder).toBe('0px');
      expect(active.tag).toBe('BUTTON'); expect(active.icons).toBe(0);
      expect(Math.abs(active.mediaHeight - idle.media.height)).toBeLessThanOrEqual(1);
      if (key === 'Enter' && [390, 1280].includes(width)) {
        // Owner previews show the resting pointer appearance; keyboard focus was checked above.
        await card.locator('.overview-camera-heading h4').click();
        await page.screenshot({ path: testInfo.outputPath(`heading-overview-camera-${width}-live.png`), fullPage: true });
        fs.writeFileSync(testInfo.outputPath(`heading-camera-layout-${width}.json`), JSON.stringify({ width, idle, active }, null, 2));
        await toggle.focus();
      }
      await page.keyboard.press(key);
      await expect(toggle).toBeFocused();
      await expect(toggle).toHaveAccessibleName('Play live view for Example live enclosure');
      await expect(toggle.locator('.ph-play')).toBeVisible();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(fixture.errors).toEqual([]);
  });
}

test('Camera heading keeps long-name cards, source failures and Owner recovery usable at every width', async ({ page }) => {
  for (const width of [320, 390, 820, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const fixture = await installFixture(page, { cameraStatus: 'unavailable', enclosureName: 'Example enclosure with a long keeper-selected name for the upper forest canopy' });
    await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    const card = page.locator('.overview-card').first(), heading = card.locator('.overview-camera-heading');
    const source = heading.locator('[data-overview-camera-source]');
    await expect(source).toBeVisible(); await expect(source).toHaveText('Unavailable');
    const before = await heading.boundingBox();
    await card.locator('[data-overview-live]').click();
    await expect(card.locator('[data-overview-live-badge]')).toBeVisible();
    await expect(source).toBeVisible();
    expect((await heading.boundingBox()).height).toBe(before.height);
    await card.locator('[data-overview-live]').click();
    await page.route('**/api/cameras/**/live*', route => route.fulfill({ status: 424, contentType: 'application/json', body: JSON.stringify({ code: 'CAMERA_PIN_NOT_CONFIGURED' }) }));
    await card.locator('[data-overview-live]').click();
    const recovery = heading.locator('[data-overview-live-settings]');
    await expect(recovery).toBeVisible();
    await expect(card.locator('[data-overview-live-status]')).toContainText('certificate approved');
    await expect(source).toBeVisible();
    expect((await heading.boundingBox()).height).toBe(before.height);
    const button = await recovery.boundingBox(), bounds = await heading.boundingBox();
    expect(button.height).toBeGreaterThanOrEqual(44);
    expect(button.x + button.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(fixture.errors).toEqual([]);
  }
});

test('Overview first-frame pending stays a saved preview, with focusable Stop in the Camera heading', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  const fixture = await installFixture(page, { liveMode: 'pending' });
  await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const card = page.locator('.overview-card').first(), toggle = card.locator('[data-overview-live]');
  const height = (await card.locator('.overview-camera-media').boundingBox()).height;
  await toggle.focus(); await page.keyboard.press('Enter');
  await expect(card.locator('[data-overview-live-status]')).toHaveText('Starting live view…');
  await expect(card.locator('[data-overview-snapshot-frame]')).toBeVisible();
  await expect(card.locator('[data-overview-live-badge]')).toBeHidden();
  await expect(card.locator('[data-overview-live-frame]')).toBeHidden();
  await expect(card.locator('.overview-camera-media [data-overview-live]')).toHaveCount(0);
  await expect(card.locator('.overview-camera-heading [data-overview-live]')).toHaveCount(1);
  await expect(toggle).toBeFocused();
  expect(Math.abs((await card.locator('.overview-camera-media').boundingBox()).height - height)).toBeLessThanOrEqual(1);
  fixture.releaseLive();
  await expect(card.locator('[data-overview-live-badge]')).toBeVisible();
  await expect(toggle).toBeFocused();
  expect(fixture.errors).toEqual([]);
});

for (const width of [320, 390, 820, 1280]) {
  test(`Overview delayed thumbnail has an opaque accessible frame and stable settled geometry at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 }); await page.emulateMedia({ reducedMotion: 'reduce' });
    const fixture = await installFixture(page, { snapshotMode: 'delayed' });
    await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    const card = page.locator('.overview-card').first(), preview = card.locator('[data-overview-preview-state]');
    await expect(preview).toHaveAttribute('data-overview-preview-state', 'loading');
    await expect(preview).toHaveAccessibleName(/Open photo:.*Example live enclosure camera preview/);
    await expect(preview.locator('img')).toHaveAttribute('alt', 'Example live enclosure camera preview');
    await expect(preview.locator('img')).toHaveCSS('visibility', 'hidden');
    await expect(preview.locator('[data-overview-preview-placeholder]')).toBeVisible();
    const measurements = [];
    for (const scale of [100, 200]) {
      await page.evaluate(value => { document.documentElement.style.fontSize = `${value}%`; }, scale);
      measurements.push({ scale, height: (await card.locator('.overview-camera-media').boundingBox()).height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    expect(fixture.originalRequests).toEqual([]); expect(fixture.liveRequests).toEqual([]);
    fixture.releaseSnapshot();
    await expect(preview).toHaveAttribute('data-overview-preview-state', 'ready');
    await expect(preview.locator('[data-overview-preview-placeholder]')).toBeHidden();
    await expect(preview.locator('img')).toHaveCSS('visibility', 'visible');
    for (const { scale, height } of measurements) {
      await page.evaluate(value => { document.documentElement.style.fontSize = `${value}%`; }, scale);
      expect(Math.abs((await card.locator('.overview-camera-media').boundingBox()).height - height)).toBeLessThanOrEqual(1);
    }
    expect(fixture.originalRequests).toEqual([]); expect(fixture.errors).toEqual([]);
  });
}

test('Overview failed thumbnail keeps the same original-photo action and never fetches a full-resolution fallback', async ({ page }) => {
  const fixture = await installFixture(page, { snapshotMode: 'error' });
  await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const preview = page.locator('.overview-card [data-overview-preview-state]').first();
  await expect(preview).toHaveAttribute('data-overview-preview-state', 'unavailable');
  await expect(preview.locator('.evidence-thumbnail-error')).toBeVisible();
  await expect(preview).toHaveAccessibleName(/Open photo:/);
  await expect(preview.locator('img')).toHaveAttribute('src', '/__test/overview-preview.svg');
  expect(fixture.originalRequests).toEqual([]);
  await preview.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#lightbox')).toBeVisible();
  await expect.poll(() => fixture.originalRequests.length).toBe(1);
  await page.keyboard.press('Escape'); await expect(page.locator('#lightbox')).toBeHidden();
  expect(fixture.errors).toEqual([]);
});

test('Overview live camera stays off until activated, then activates, stops, and falls back', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const fixture = await installFixture(page);
  await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  const card = page.locator('.overview-card').first();
  await expect(card).toBeVisible();
  const toggle = card.locator('[data-overview-live]');

  // No autoplay: the saved snapshot is shown and no live request has been made yet.
  await expect(card.locator('[data-overview-snapshot-frame]')).toBeVisible();
  await expect(card.locator('[data-overview-live-frame]')).toBeHidden();
  await expect(card.locator('[data-overview-live-badge]')).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  expect(fixture.liveRequests).toEqual([]);

  const heightBefore = (await card.boundingBox()).height;

  // Activate: a real, keyboard-operable control with an accessible name.
  await expect(toggle).toHaveAccessibleName(/Play live view/);
  await toggle.click();
  await expect(card.locator('[data-overview-live-badge]')).toBeVisible();
  await expect(card.locator('[data-overview-live-badge]')).toHaveText('LIVE');
  await expect(card.locator('[data-overview-live-frame]')).toBeVisible();
  await expect(card.locator('[data-overview-snapshot-frame]')).toBeHidden();
  await expect(card.locator('[data-overview-live-time]')).toContainText('Updated');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(toggle).toHaveAccessibleName(/Stop live view/);
  expect(fixture.liveRequests.length).toBeGreaterThanOrEqual(1);
  expect(new URL(fixture.liveRequests[0]).searchParams.get('frame')).toBe('1');

  // No layout shift when live starts.
  const heightLive = (await card.boundingBox()).height;
  expect(Math.abs(heightLive - heightBefore)).toBeLessThanOrEqual(1);

  // Stop returns to the saved snapshot with no badge.
  await toggle.click();
  await expect(card.locator('[data-overview-snapshot-frame]')).toBeVisible();
  await expect(card.locator('[data-overview-live-frame]')).toBeHidden();
  await expect(card.locator('[data-overview-live-badge]')).toBeHidden();
  await expect(toggle).toHaveText('Play live view');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  const settled = fixture.liveRequests.length;
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  expect(fixture.liveRequests.length).toBe(settled);

  expect(fixture.errors).toEqual([]);
});

test('Overview live camera falls back honestly when the camera needs the Owner', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const fixture = await installFixture(page, { liveMode: 'error' });
  await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  const card = page.locator('.overview-card').first();
  const mediaBefore = (await card.locator('.overview-camera-media').boundingBox()).height;
  const play = card.locator('[data-overview-live]');
  await play.focus(); await page.keyboard.press('Space');

  const status = card.locator('[data-overview-live-status]');
  await expect(status).toContainText(/certificate approved/i);
  await expect(card.locator('[data-overview-snapshot-frame]')).toBeVisible();
  await expect(card.locator('[data-overview-live-frame]')).toBeHidden();
  await expect(card.locator('[data-overview-live-badge]')).toBeHidden();
  await expect(card.locator('[data-overview-live]')).toHaveText('Play live view');
  await expect(play).toBeFocused();
  await expect(page.locator('#lightbox')).toBeHidden();
  // The preview slot keeps its fixed height across states.
  expect(Math.abs((await card.locator('.overview-camera-media').boundingBox()).height - mediaBefore)).toBeLessThanOrEqual(1);
  // The honest message is a flow callout that never overlaps the saved snapshot.
  const geometry = await card.evaluate(el => {
    const media = el.querySelector('.overview-camera-media').getBoundingClientRect();
    const note = el.querySelector('[data-overview-live-status]').getBoundingClientRect();
    return { noteTop: note.top, mediaBottom: media.bottom };
  });
  expect(geometry.noteTop).toBeGreaterThanOrEqual(geometry.mediaBottom - 1);
  // Owner session gets a direct next step, sized within the card.
  const settings = card.locator('[data-overview-live-settings]');
  await expect(settings).toBeVisible();
  const fit = await card.evaluate(el => {
    const button = el.querySelector('[data-overview-live-settings]').getBoundingClientRect();
    return { buttonRight: button.right, cardRight: el.getBoundingClientRect().right };
  });
  expect(fit.buttonRight).toBeLessThanOrEqual(fit.cardRight + 1);
  expect(fixture.errors).toEqual([]);
});

test('Overview live camera stops when a modal opens and never breaks the 320/390 layout', async ({ page }) => {
  for (const viewport of [{ width: 320, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const fixture = await installFixture(page);
    await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app-loading-splash')).toBeHidden();

    const card = page.locator('.overview-card').first();
    const toggle = card.locator('[data-overview-live]');
    await expect(toggle).toBeVisible();
    const overflowBefore = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    const heightBefore = (await card.boundingBox()).height;

    await toggle.click();
    await expect(card.locator('[data-overview-live-badge]')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const heightLive = (await card.boundingBox()).height;
    // Starting live must not shift the surrounding card.
    expect(Math.abs(heightLive - heightBefore)).toBeLessThanOrEqual(1);

    // Opening the shared lightbox is a modal switch: it tears down the live feed behind it.
    await card.locator('[data-overview-live-frame] .evidence-image-button').click();
    await expect(page.locator('#lightbox')).toBeVisible();
    await expect(card.locator('[data-overview-live]')).toHaveText('Play live view');
    await page.keyboard.press('Escape');
    await expect(page.locator('#lightbox')).toBeHidden();

    // A fixable fallback keeps both actions inside the card at this width (no clipping) and the
    // message below the preview (no overlap).
    await page.route('**/api/cameras/**/live*', route => route.fulfill({
      status: 424,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'CAMERA_PIN_NOT_CONFIGURED', status: 'unavailable' })
    }));
    const heightBeforeFallback = (await card.locator('.overview-camera-media').boundingBox()).height;
    await toggle.click();
    await expect(card.locator('[data-overview-live-settings]')).toBeVisible();
    const fallbackFit = await card.evaluate(el => {
      const media = el.querySelector('.overview-camera-media').getBoundingClientRect();
      const note = el.querySelector('[data-overview-live-status]').getBoundingClientRect();
      const button = el.querySelector('[data-overview-live-settings]').getBoundingClientRect();
      return { mediaHeight: media.height, noteTop: note.top, mediaBottom: media.bottom, buttonRight: button.right, cardRight: el.getBoundingClientRect().right };
    });
    expect(Math.abs(fallbackFit.mediaHeight - heightBeforeFallback)).toBeLessThanOrEqual(1);
    expect(fallbackFit.noteTop).toBeGreaterThanOrEqual(fallbackFit.mediaBottom - 1);
    expect(fallbackFit.buttonRight).toBeLessThanOrEqual(fallbackFit.cardRight + 1);

    expect(overflowBefore).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(fixture.errors).toEqual([]);
  }
});
