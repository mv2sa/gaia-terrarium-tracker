'use strict';

const { test, expect } = require('./smoke-server-fixture');
const { setupGhostEditsFixture, auditRuntimeGuards } = require('./ghost-edits-fixture');

const GiB = 1024 ** 3;

async function twoEnclosures(page) {
  const writes = [];
  await setupGhostEditsFixture(page, { timelapseVideos: { videos: [{ filename: 'timelapse_2026-10-01.mp4',
    videoUrl: '/saved-timelapse.mp4', size: 1024, version: 'saved-version' }] } });
  const terrariums = [{ id: 'example-treebark', name: 'East' }, { id: 'west', name: 'West' }]
    .map(t => ({ ...t, has_camera: true, has_sensors: true }));
  await page.route(url => url.pathname === '/api/terrariums', route => route.fulfill({ json: {
    default_terrarium: terrariums[0].id, terrariums
  } }));
  await page.route(url => /^\/api\/(terrariums|timelapse\/videos)\//.test(url.pathname), route => {
    writes.push(route.request().url());
    return route.fulfill({ status: 409, json: { error: 'Busy' } });
  });
  return writes;
}

async function switchWest(page) {
  await page.locator('#terrarium-switcher').selectOption('west', { force: true });
  await expect(page.locator('#terrarium-logo-name')).toHaveText('West');
}

for (const [reviewLabel, title, message, confirmLabel] of [
  ['Enclosure removal', 'Delete saved data and remove from list?', 'Remove East (east) and permanently delete its recordings? Original camera frames stay unchanged.', 'Delete data and remove'],
  ['Video removal', 'Delete video?', 'Delete timelapse_2026-10-01.mp4 from East (east)? Original photos stay unchanged.', 'Delete video'],
  ['Video cancellation', 'Cancel generation?', 'Cancel timelapse generation for East? The partial video will be discarded.', 'Cancel generation'],
  ['Browser removal', 'Remove all my browsers?', 'Stop closed-tab alerts on every browser linked to your account. Incident history and open-tab alerts stay unchanged.', 'Remove all my browsers']
]) {
  test(`${reviewLabel} keeps the review and actions keyboard reachable at 240px height`, async ({ page }, info) => {
    await twoEnclosures(page);
    await page.setViewportSize({ width: 568, height: 240 });
    await page.goto('/?tab=tab-settings&settings=timelapse-capture');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    for (const scale of [100, 200]) {
      await page.evaluate(options => {
        document.documentElement.style.fontSize = `${options.scale}%`;
        window.showConfirmDialog({ ...options, scrollable: true, actionReview: true, cancelLabel: 'Cancel', variant: 'danger' });
      }, { reviewLabel, title, message, confirmLabel, scale });
      const review = page.getByRole('region', { name: reviewLabel });
      await expect(review).toBeFocused();
      await expect(review).toHaveText(message);
      const geometry = await review.evaluate(el => {
        const card = el.closest('.system-dialog-card');
        const copy = el.closest('.system-dialog-copy');
        const box = el.getBoundingClientRect(), frame = card.getBoundingClientRect();
        return { visible: Math.min(box.bottom, frame.bottom, copy.getBoundingClientRect().bottom) - Math.max(box.top, frame.top, copy.getBoundingClientRect().top),
          line: parseFloat(getComputedStyle(el.querySelector('p')).lineHeight), overflow: card.scrollWidth - card.clientWidth };
      });
      expect(geometry.visible).toBeGreaterThanOrEqual(geometry.line);
      expect(geometry.overflow).toBeLessThanOrEqual(1);
      await expect(review).toBeInViewport({ ratio: 1 });
      await page.keyboard.press('End');
      await expect.poll(() => review.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
      await page.keyboard.press('Home');
      await expect.poll(() => review.evaluate(el => el.scrollTop)).toBe(0);
      await page.screenshot({ path: info.outputPath(`review-${scale}.png`), animations: 'disabled' });
      for (const id of ['cancel', 'confirm']) {
        await page.keyboard.press('Tab');
        const button = page.locator(`#system-dialog-${id}`);
        await expect(button).toBeFocused();
        await expect(button).toBeInViewport({ ratio: 1 });
      }
      await page.keyboard.press('Escape');
      await expect(page.locator('#system-dialog-modal')).toBeHidden();
    }
  });
}

test('an out-of-order removal receipt cannot resurrect an enclosure or move a newer selection', async ({ page }) => {
  await setupGhostEditsFixture(page);
  const east = { id: 'example-treebark', name: 'East' }, west = { id: 'west', name: 'West' };
  const fern = { id: 'fern', name: 'Fern' }, moss = { id: 'moss', name: 'Moss' };
  let rows = [east, west, fern, moss];
  const writes = [];
  const sent = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route(url => url.pathname === '/api/terrariums', route => route.fulfill({ json: {
    scope: 'real', terrariums: rows, default_terrarium: null
  } }));
  await page.route('**/api/terrariums/*', async route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1);
    writes.push([route.request().method(), id]);
    rows = rows.filter(t => t.id !== id);
    const receipt = { removed: id, preservedData: true, terrariums: rows, default_terrarium: null };
    if (id === east.id) { sent.resolve(); await release.promise; }
    await route.fulfill({ json: receipt });
  });
  await page.goto('/?tab=tab-settings&settings=setup-hardware&section=manage-terrariums-section');
  const remove = page.locator('#btn-remove-terrarium'), confirm = page.locator('#system-dialog-confirm');
  const picker = page.locator('#terrarium-switcher');
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/terrariums' && writes.length === 2);
  try {
    await remove.click(); await confirm.click(); await sent.promise;
    await switchWest(page);
    await remove.click(); await confirm.click();
    await expect(page.locator('#terrarium-logo-name')).toHaveText('Fern');
    await picker.selectOption('moss', { force: true });
    await expect(page.locator('#terrarium-logo-name')).toHaveText('Moss');
  } finally { release.resolve(); }
  await refreshed;
  await expect(picker).toHaveValue('moss');
  await expect(picker.locator('option')).toHaveText(['Fern', 'Moss']);
  expect(new URL(page.url()).searchParams.get('terrarium')).toBe('moss');
  expect(writes).toEqual([['DELETE', east.id], ['DELETE', west.id]]);
});

test('leaving the removal section, subpage or tab retires file deletion and its confirmation', async ({ page }) => {
  const writes = await twoEnclosures(page);
  await page.goto('/?tab=tab-settings&settings=setup-hardware&section=manage-terrariums-section');
  const preserve = page.locator('#preserve-terrarium-data');
  const section = page.locator('#manage-terrariums-section .settings-section-toggle').first();
  const remove = page.locator('#btn-remove-terrarium');
  for (const [away, back] of [[section, section],
    [page.locator('#settings-subpage-chip-timelapse-capture'), page.locator('#settings-subpage-chip-setup-hardware')],
    [page.locator('.tab-btn[data-tab="tab-timeline"]'), page.locator('.tab-btn[data-tab="tab-settings"]')]]) {
    await preserve.uncheck();
    await away.click();
    await back.click();
    await expect(preserve).toBeChecked();
    await expect(remove).toHaveText('Remove from list');
    await preserve.uncheck();
    await remove.click();
    await expect(page.locator('#system-dialog-confirm')).toHaveText('Delete data and remove');
    await away.evaluate(button => button.click());
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    await back.click();
    await expect(preserve).toBeChecked();
  }
  expect(writes).toEqual([]);
  await page.route(url => url.pathname === '/api/terrariums/example-treebark', route => {
    expect(route.request().postDataJSON()).toEqual({ preserveData: true });
    return route.fulfill({ status: 409, json: { error: 'Synthetic refusal' } });
  });
  await remove.click();
  await expect(page.locator('#system-dialog-confirm')).toHaveText('Remove from list');
  const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/terrariums/example-treebark');
  await page.locator('#system-dialog-confirm').click();
  expect((await response).status()).toBe(409);
});

test('removal defaults to keeping data after Escape, switching and refusal', async ({ page }) => {
  const writes = await twoEnclosures(page);
  await page.goto('/?tab=tab-settings&settings=setup-hardware&section=manage-terrariums-section');
  const preserve = page.locator('#preserve-terrarium-data');
  const remove = page.locator('#btn-remove-terrarium');
  for (const control of [preserve, remove]) {
    await expect(control).toHaveAccessibleDescription(/Either choice clears the live camera connection and its saved credentials/);
  }
  await preserve.uncheck();
  await remove.press('Enter');
  await expect(page.locator('#system-dialog-modal')).toContainText('East');
  await expect(page.locator('#system-dialog-modal')).toContainText('disconnect the live camera and clear its saved credentials');
  await page.keyboard.press('Escape');
  await expect(preserve).toBeChecked();
  await preserve.uncheck();
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  await expect(preserve).toBeChecked();
  await preserve.uncheck();
  await switchWest(page);
  await expect(preserve).toBeChecked();
  expect(writes).toEqual([]);
  await page.setViewportSize({ width: 320, height: 780 });
  await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  await preserve.uncheck();
  await remove.evaluate(el => { el.click(); el.click(); });
  await expect(page.locator('#system-dialog-modal')).toContainText('West');
  await expect(page.locator('#system-dialog-confirm')).toBeInViewport();
  await page.locator('#system-dialog-confirm').click();
  await expect(remove).toBeEnabled();
  await expect(preserve).toBeChecked();
  expect(writes.map(url => new URL(url).pathname)).toEqual(['/api/terrariums/west']);
  await page.route('**/api/terrariums/west', route => {
    expect(route.request().postDataJSON()).toEqual({ preserveData: true });
    return route.fulfill({ json: { removed: 'west', preservedData: true, cameraCleanupPending: true, default_terrarium: 'example-treebark',
      terrariums: [{ id: 'example-treebark', name: 'East', has_camera: true, has_sensors: true }] } });
  });
  await remove.click();
  await expect(page.locator('#system-dialog-confirm')).toHaveText('Remove from list');
  await expect(page.locator('#system-dialog-modal')).toContainText('disconnect the live camera and clear its saved credentials');
  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#toast-container')).toContainText('Live camera disconnected. Credential cleanup is pending.');
  await expect(page.locator('#terrarium-logo-name')).toHaveText('East');
  await expect(preserve).toBeChecked();
  await expect(remove).toBeHidden();
});

for (const action of ['delete', 'cancel']) {
  test(`leaving timelapse closes the ${action} review without sending a request`, async ({ page }) => {
    const writes = await twoEnclosures(page);
    await page.route('**/api/timelapse/cancel?*', route => {
      writes.push(route.request().url());
      return route.fulfill({ status: 409, json: {} });
    });
    if (action === 'cancel') await page.route('**/api/timelapse/render-status?*', route => route.fulfill({
      json: { status: 'rendering', phase: 'encoding', renderId: 'synthetic' }
    }));
    await page.goto('/?tab=tab-settings&settings=timelapse-capture');
    if (action === 'delete') await page.locator('#timelapse-video-select').selectOption('timelapse_2026-10-01.mp4');
    await page.locator(`#btn-${action}-timelapse`).click();
    await expect(page.locator('#system-dialog-modal .action-review')).toBeVisible();
    await page.locator('#settings-subpage-chip-setup-hardware').evaluate(button => button.click());
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    await page.locator('#settings-subpage-chip-timelapse-capture').click();
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    expect(writes).toEqual([]);
  });
}

test('video deletion retires on Back despite identical names; success loads the surviving clip', async ({ page }) => {
  const writes = await twoEnclosures(page);
  const filename = 'timelapse_2026-10-01.mp4';
  await page.goto('/?tab=tab-settings&settings=timelapse-capture');
  await expect(page.locator('#timelapse-player-card')).toBeVisible();
  await switchWest(page);
  const select = page.locator('#timelapse-video-select');
  const remove = page.locator('#btn-delete-timelapse');
  await select.selectOption(filename);
  await remove.click();
  await expect(page.locator('#system-dialog-modal')).toContainText('West');
  await page.goBack();
  await expect(page.locator('#terrarium-logo-name')).toHaveText('East');
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  expect(writes).toEqual([]);
  await select.selectOption(filename);
  await page.route('**/api/timelapse/videos/*', route => {
    expect(route.request().postDataJSON()).toEqual({ version: 'saved-version' });
    writes.push(route.request().url());
    return route.fulfill({ json: { deleted: true, filename } });
  });
  await page.route('**/api/timelapse/videos?*', route => route.fulfill({ json: { videos: [
    { filename: 'timelapse.mp4', videoUrl: '/saved-timelapse.mp4?remaining', size: 1024 }
  ] } }));
  await page.route('**/api/timelapse/render-status?*', route => route.fulfill({ json: {
    status: 'idle', videoExists: true, videoUrl: '/saved-timelapse.mp4?remaining'
  } }));
  await remove.click();
  await page.locator('#system-dialog-confirm').click();
  await expect(select).toHaveValue('');
  for (const id of ['watch', 'download']) await expect(page.locator(`#link-${id}-timelapse`)).toHaveAttribute('href', /remaining/);
  await expect(page.locator('#timelapse-player')).toHaveAttribute('src', /remaining/);
  expect(writes.map(url => new URL(url).searchParams.get('terrarium'))).toEqual(['example-treebark']);
});

test('invalid hidden range reopens and focuses the field; speed follows playback', async ({ page }) => {
  const { mutations } = await setupGhostEditsFixture(page);
  await page.goto('/?tab=tab-settings&settings=timelapse-capture');
  await expect(page.locator('#timelapse-player-card')).toBeVisible();
  const summary = page.locator('.timelapse-range > summary');
  await summary.click();
  const start = page.locator('#timelapse-start-date');
  await start.fill('2026-10-04');
  await page.locator('#timelapse-end-date').fill('2026-10-01');
  await summary.click();
  await page.locator('#btn-generate-timelapse').click();
  await expect(start).toBeFocused();
  await expect(start).toHaveAttribute('aria-invalid', 'true');
  expect(mutations.filter(m => m.path === '/api/timelapse/render')).toEqual([]);
  await page.locator('#timelapse-player').evaluate(el => { el.playbackRate = 2; });
  await expect(page.locator('.timelapse-speed-btn[data-speed="2"]')).toHaveAttribute('aria-pressed', 'true');
});
const storage = overrides => ({ target: 'scratch', stage: 'selection', reason: 'staging_limit', availableBytes: 3 * GiB,
  reserveBytes: GiB, requestedBytes: 5 * GiB, reservedBytes: 0, limitBytes: 4 * GiB, ...overrides });
const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone-390', width: 390, height: 844 },
  { name: 'phone-320', width: 320, height: 780 },
  { name: 'phone-390-text-200', width: 390, height: 844, textScale: 2 },
  { name: 'phone-320-text-200', width: 320, height: 780, textScale: 2 }
];

async function screenshotRecovery(page, testInfo, name) {
  await expect(page.locator('#toast-container .toast')).toHaveCount(0, { timeout: 6000 });
  await page.locator('#btn-generate-timelapse').scrollIntoViewIfNeeded();
  const clip = await page.locator('#btn-generate-timelapse').evaluate(el => {
    const start = el.getBoundingClientRect();
    const end = document.getElementById('timelapse-storage-recovery').getBoundingClientRect();
    return { x: start.left + scrollX, y: start.top + scrollY, width: start.width, height: end.bottom - start.top };
  });
  const file = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path: file, clip, fullPage: true, animations: 'disabled' });
  await testInfo.attach(name, { path: file, contentType: 'image/png' });
}

async function assertFits(page) {
  const geometry = await page.locator('#timelapse-storage-recovery').evaluate(el => {
    const box = el.getBoundingClientRect();
    const status = document.getElementById('timelapse-render-status');
    const generate = document.getElementById('btn-generate-timelapse');
    return { left: box.left, right: box.right, viewport: innerWidth,
      overflow: document.documentElement.scrollWidth > innerWidth,
      overflowElements: [...document.querySelectorAll('body *')].filter(node => node.getClientRects().length && node.getBoundingClientRect().right > innerWidth + 1)
        .map(node => `${node.tagName}#${node.id}.${node.className}`).slice(0, 20),
      overflowingContent: [...document.querySelectorAll('#timelapse-settings-section *')].filter(node => node.getClientRects().length && node.scrollWidth > node.clientWidth + 1)
        .map(node => `${node.tagName}#${node.id}.${node.className} ${node.scrollWidth}/${node.clientWidth}`).slice(0, 20),
      localOverflow: el.scrollWidth > el.clientWidth,
      adjacent: generate.nextElementSibling === status && status.nextElementSibling === el,
      beforePlayer: el.compareDocumentPosition(document.getElementById('timelapse-player-card')) === Node.DOCUMENT_POSITION_FOLLOWING };
  });
  expect(geometry.adjacent).toBe(true);
  expect(geometry.beforePlayer).toBe(true);
  expect(geometry.left).toBeGreaterThanOrEqual(0);
  expect(geometry.right).toBeLessThanOrEqual(geometry.viewport);
  expect(geometry.overflow, JSON.stringify([geometry.overflowElements, geometry.overflowingContent])).toBe(false);
  expect(geometry.localOverflow).toBe(false);
  expect((await page.locator('#timelapse-storage-recovery summary').boundingBox()).height).toBeGreaterThanOrEqual(44);
}

async function assertMinimalPanel(page) {
  const panel = page.getByRole('region', { name: 'Timelapse storage recovery', exact: true });
  await expect(panel).toBeVisible();
  expect(await panel.evaluate(el => [...el.children].map(node => node.tagName))).toEqual(['P', 'DL', 'DETAILS']);
  await expect(panel.locator(':scope > :last-child')).toHaveClass('timelapse-storage-details');
  await expect(panel.locator('button, a, [data-storage-action], .timelapse-storage-note')).toHaveCount(0);
  await expect(panel).not.toContainText('Daily Best usually');
  await expect(panel).not.toContainText('Existing saved videos are unchanged');
  await expect(panel).not.toContainText('Saved videos remain available');
}

for (const viewport of VIEWPORTS) {
  test(`minimal storage feedback preserves existing controls, drafts and saved video on ${viewport.name}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const { errors, consoleErrors } = await setupGhostEditsFixture(page);
    let diagnostic = storage();
    const requests = [];
    await page.route(url => url.pathname === '/api/timelapse/render', async route => {
      const request = route.request();
      const url = new URL(request.url());
      requests.push({ method: request.method(), terrarium: url.searchParams.get('terrarium'), selection: request.postDataJSON() });
      await route.fulfill({ status: 503, json: { message: '/private/raw-error', storage: diagnostic } });
    });
    await page.goto('/?tab=tab-settings&settings=timelapse-capture');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    if (viewport.textScale) await page.addStyleTag({ content: `html { font-size: ${viewport.textScale * 100}% !important; }` });
    await expect(page.locator('#timelapse-player-card')).toBeVisible();
    const mode = page.locator('#timelapse-mode');
    await mode.selectOption('all');
    await page.locator('#timelapse-output').selectOption('dated');
    await page.locator('#timelapse-crossfade').uncheck();
    await page.locator('#timelapse-stabilize').uncheck();
    await page.locator('#timelapse-downscale-hd').check();
    await page.locator('#timelapse-dark-enabled').uncheck();
    await page.locator('#timelapse-blur-threshold').evaluate(el => { el.value = '61'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.locator('.timelapse-range > summary').click();
    await page.locator('#timelapse-start-date').fill('2026-10-01');
    await page.locator('#timelapse-end-date').fill('2026-10-05');
    await page.locator('#timelapse-start-time').fill('08:00');
    await page.locator('#timelapse-end-time').fill('20:00');
    await page.locator('.timelapse-range > summary').click();
    await page.locator('#timelapse-video-select').selectOption('timelapse_2026-10-01.mp4');
    const before = await page.locator('#timelapse-controls-container').evaluate(el => ({
      options: [...el.querySelectorAll('input, select')].map(field => [field.id, field.value, field.checked]),
      video: document.getElementById('timelapse-player').getAttribute('src'),
      download: document.getElementById('link-download-timelapse').href
    }));
    const generate = page.locator('#btn-generate-timelapse');
    const recovery = page.locator('#timelapse-storage-recovery');
    await generate.click();
    await expect(recovery).toBeVisible();
    await expect(page.locator('#timelapse-render-status')).toHaveText('This selection needs more temporary storage.');
    await assertMinimalPanel(page);
    await expect(recovery).not.toContainText('/private');
    await screenshotRecovery(page, testInfo, `storage-selection-${viewport.name}`);
    await assertFits(page);
    const details = recovery.locator('.timelapse-storage-details');
    await details.locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect(details.locator('summary')).toBeFocused();
    expect(await details.locator('summary').evaluate(el => getComputedStyle(el).outlineStyle)).not.toBe('none');
    await expect(details).toHaveJSProperty('open', true);
    await expect(details.locator('dd')).toHaveText(['Temporary storage', 'Selecting photos', '5 GiB', '0 B', '4 GiB']);
    await assertFits(page);
    if (viewport.name === 'desktop' || viewport.name === 'phone-320') {
      await screenshotRecovery(page, testInfo, `storage-details-${viewport.name}`);
    }
    await page.keyboard.press('Enter');
    await expect(details).toHaveJSProperty('open', false);
    expect(await page.locator('#timelapse-controls-container').evaluate(el => ({
      options: [...el.querySelectorAll('input, select')].map(field => [field.id, field.value, field.checked]),
      video: document.getElementById('timelapse-player').getAttribute('src'),
      download: document.getElementById('link-download-timelapse').href
    }))).toEqual(before);
    expect((await auditRuntimeGuards(page)).hasUnsavedDrafts).toBe(true);
    await page.waitForLoadState('networkidle');
    expect(requests).toHaveLength(1);

    // The existing controls own all changes. Editing mode neither changes other options nor renders.
    await mode.selectOption('daily-best');
    await expect(recovery).toBeHidden();
    await expect(page.locator('#timelapse-threshold-controls')).toBeHidden();
    await expect(page.locator('#link-ffmpeg-list')).toHaveAttribute('href', /mode=daily-best/);
    const afterMode = await page.locator('#timelapse-controls-container').evaluate(el => ({
      options: [...el.querySelectorAll('input, select')].map(field => [field.id, field.value, field.checked]),
      video: document.getElementById('timelapse-player').getAttribute('src'),
      download: document.getElementById('link-download-timelapse').href
    }));
    expect(afterMode).toEqual({ ...before, options: before.options.map(field => field[0] === 'timelapse-mode' ? [field[0], 'daily-best', field[2]] : field) });
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    const rangeSummary = page.locator('.timelapse-range > summary');
    await rangeSummary.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.timelapse-range')).toHaveJSProperty('open', true);
    await page.locator('#timelapse-start-date').focus();
    await expect(page.locator('#timelapse-start-date')).toBeFocused();
    await expect(page.locator('#timelapse-start-date')).toHaveValue('2026-10-01');
    await page.locator('#timelapse-start-date').fill('2026-10-02');
    await expect(page.locator('#link-ffmpeg-list')).toHaveAttribute('href', /startDate=2026-10-02/);
    await page.waitForLoadState('networkidle');
    expect(requests).toHaveLength(1);

    // Below-floor refusal leads with operator recovery; sampling is not presented as a remedy.
    diagnostic = storage({ stage: 'preflight', reason: 'reserve', availableBytes: GiB / 2, requestedBytes: null });
    await generate.click();
    await expect(recovery).toBeVisible();
    await expect(recovery).toContainText('A smaller selection cannot fix the minimum free-space requirement.');
    await assertMinimalPanel(page);
    await assertFits(page);
    await screenshotRecovery(page, testInfo, `storage-floor-${viewport.name}`);
    expect(requests).toHaveLength(2);
    expect(requests.every(request => request.method === 'POST' && request.terrarium === 'example-treebark')).toBe(true);
    expect(requests[1].selection).toMatchObject({ mode: 'daily-best', startDate: '2026-10-02', endDate: '2026-10-05',
      startTime: '08:00', endTime: '20:00', output: 'dated', crossfade: false, stabilize: false, downscaleHd: true,
      darkEnabled: false, blurThreshold: 61 });
    expect(errors).toEqual([]); expect(consoleErrors).toEqual([]);
  });
}

const ASYNC_FAILURES = [
  { name: 'quota', viewport: VIEWPORTS[0], reason: 'edquot', stage: 'encoding', availableBytes: '<img src=x>',
    title: 'The server reached its video storage quota.', guidance: 'Free space alone may not resolve a quota limit.' },
  { name: 'probe', viewport: VIEWPORTS[3], reason: 'probe_unavailable', stage: 'preflight', availableBytes: null,
    title: 'Video storage could not be checked.', guidance: 'This does not mean the disk is full.' }
];

for (const failure of ASYNC_FAILURES) {
  test(`accepted POST followed by async ${failure.name} failure shows minimal accessible storage feedback`, async ({ page }, testInfo) => {
    const { viewport } = failure;
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const { errors, consoleErrors } = await setupGhostEditsFixture(page);
    let started = false, polls = 0, attempts = 0;
    await page.route('**/api/timelapse/render*', async route => {
      if (new URL(route.request().url()).pathname === '/api/timelapse/render') {
        started = true;
        attempts += 1;
        return route.fulfill({ json: { status: 'started' } });
      }
      if (!started) return route.fulfill({ json: { status: 'idle', videoExists: true, videoUrl: '/saved-timelapse.mp4' } });
      polls += 1;
      return route.fulfill({ json: polls === 1 ? { status: 'rendering', pct: 10 } : {
        status: 'error', error: '/private/worker-error', videoExists: true, videoUrl: '/saved-timelapse.mp4',
        storage: storage({ target: 'output', stage: failure.stage, reason: failure.reason, availableBytes: failure.availableBytes, reserveBytes: null,
          requestedBytes: null, reservedBytes: null, limitBytes: null, path: '/private/path' })
      } });
    });
    await page.goto('/?tab=tab-settings&settings=timelapse-capture');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    if (viewport.textScale) await page.addStyleTag({ content: `html { font-size: ${viewport.textScale * 100}% !important; }` });
    await page.locator('#btn-generate-timelapse').click();
    const recovery = page.locator('#timelapse-storage-recovery');
    await expect(recovery).toBeVisible();
    await expect(page.locator('#timelapse-render-status')).toHaveText(failure.title);
    await expect(page.locator('#timelapse-render-status')).toHaveAttribute('role', 'status');
    await expect(recovery).toContainText(failure.guidance);
    await expect(recovery.locator('.timelapse-storage-metrics dd')).toHaveText(['Unknown', 'Unknown']);
    await expect(recovery.locator('img, script, button')).toHaveCount(0);
    await expect(recovery).not.toContainText('/private');
    await expect(page.locator('#timelapse-player-card')).toBeVisible();
    await expect(page.locator('#btn-generate-timelapse')).toBeEnabled();
    await assertMinimalPanel(page);
    await assertFits(page);
    await screenshotRecovery(page, testInfo, `storage-output-${failure.name}-${viewport.name}`);
    await recovery.locator('summary').focus();
    await page.keyboard.press('Space');
    await expect(recovery.locator('details')).toHaveJSProperty('open', true);
    await expect(recovery.locator('summary')).toBeFocused();
    await assertFits(page);
    expect(attempts).toBe(1);
    expect(errors).toEqual([]); expect(consoleErrors).toEqual([]);
  });
}
