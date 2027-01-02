const { expect, test, themes, fixture } = require('./feedback-fixture');
const { overviewSensorSummaryKey } = require('../../lib/overview-sensor-selection');

const SUMMARY_DAY_MS = 24 * 60 * 60 * 1000;
const SUMMARY_HALF_DAY_MS = SUMMARY_DAY_MS / 2;

for (const covered of [false, true]) {
  test(`Caretaker denial retires the original and keeps viewer keys, covered: ${covered}`, async ({ page }) => {
    await fixture(page);
    const release = Promise.withResolvers();
    await page.route('**/api/caretaker-note?*', async route => {
      await release.promise;
      await route.fulfill({ status: 403, json: {} });
    });
    await page.route('**/assets/brand/gaia-full.svg', route => route.abort());
    const close = page.locator('#close-lightbox');
    const refresh = page.locator('#lightbox-refresh-source');
    const opener = page.locator('#timeline-list .evidence-image-button').first();
    try {
      await page.goto('/?tab=tab-timeline&date=2026-11-01');
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      await opener.press('Enter');
      await expect(refresh).toBeVisible();
      await page.keyboard.press('Tab');
      await expect(refresh).toBeFocused();
      if (covered) {
        await page.evaluate(async () => {
          const { showConfirmDialog } = await import('/components.js');
          void showConfirmDialog({ title: 'Keep reviewing?' });
        });
        await expect(page.locator('#system-dialog-confirm')).toBeFocused();
      } else await expect(page.locator('#system-dialog-modal')).toBeHidden();
    } finally { release.resolve(); }
    await expect(refresh).toBeHidden();
    if (covered) {
      await expect(page.locator('#system-dialog-confirm')).toBeFocused();
      await page.keyboard.press('Escape');
    } else await expect(close).toBeFocused();
    for (const key of ['Tab', 'Shift+Tab']) {
      await expect(close).toBeFocused();
      await page.keyboard.press(key);
      await expect(close).toBeFocused();
    }
    await page.keyboard.press('Escape');
    await expect(page.locator('#lightbox')).toBeHidden();
    await opener.press('Enter');
    await expect(page.locator('#lightbox')).toBeHidden();
    await expect(page.locator('#lightbox-img')).not.toHaveAttribute('src');
  });
}

test('a replaced Overview photo opener returns to its visible view heading', async ({ page }) => {
  await fixture(page);
  await page.goto('/?tab=tab-overview&terrarium=example-treebark');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const photo = page.locator('#overview-grid .evidence-image-button').first();
  await photo.press('Enter');
  await expect(page.locator('#close-lightbox')).toBeFocused();
  expect(await photo.evaluate(async previous => {
    const { appContext } = await import('/app/runtime-context.js');
    const { loadOverview } = await import('/app/features/overview/index.js');
    await loadOverview(appContext, { background: true });
    return previous.isConnected;
  })).toBe(false);
  await page.goBack();
  const heading = page.locator('#tab-overview-heading');
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
});

test('double Forward cannot open a Timeline photo after Stay in Settings', async ({ page }) => {
  await fixture(page);
  await page.goto('/?tab=tab-settings&settings=setup-hardware&section=dashboard-config-section&date=2026-11-01&terrarium=example-treebark');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('.tab-btn[data-tab="tab-timeline"]').click();
  await page.locator('#timeline-list .evidence-image-button').first().press('Enter');
  await expect(page.locator('#close-lightbox')).toBeFocused();
  await page.goBack();
  await expect(page.locator('#lightbox')).toBeHidden();
  await page.goBack();
  const draft = page.locator('#terrarium-display-name');
  await draft.fill('Keep my draft');
  await page.goForward();
  const stay = page.getByRole('button', { name: 'Stay in Settings' });
  await expect(stay).toBeVisible();
  await page.goForward();
  expect(await page.evaluate(() => history.state.lightboxOpen)).toBe(true);
  await stay.click();
  await expect(page).toHaveURL(/tab=tab-settings/);
  await expect(page.locator('#tab-settings')).toHaveClass(/active/);
  await expect(draft).toHaveValue('Keep my draft');
  await expect(page.locator('#lightbox')).toBeHidden();
  await expect(page.locator('#lightbox-img')).not.toHaveAttribute('src');
  expect(await page.evaluate(() => Object.keys(history.state).some(key => key.startsWith('lightbox')))).toBe(false);
  await page.locator('.tab-btn[data-tab="tab-timeline"]').click();
  await expect(stay).toBeVisible();
});

test('the newest toast stays visible over a short stack without stealing range focus', async ({ page }) => {
  await fixture(page);
  await page.setViewportSize({ width: 568, height: 240 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/?tab=tab-settings&settings=timelapse-capture');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const visible = el => {
    const rect = el.getBoundingClientRect(), stack = el.parentElement.getBoundingClientRect();
    return rect.top >= stack.top - 0.5 && rect.bottom <= stack.bottom + 0.5;
  };
  const hub = page.locator('#toast-container');
  const latest = hub.getByRole('status').last();
  await page.locator('#btn-reload-timelapse').evaluate(button => {
    for (let i = 0; i < 6; i++) button.click();
  });
  await expect(latest).toHaveText('Timelapse player reloaded.');
  expect(await latest.evaluate(visible)).toBe(true);
  await page.evaluate(() => {
    const el = id => document.getElementById(id);
    el('btn-reload-timelapse').click();
    el('timelapse-start-date').value = '2026-10-02';
    el('timelapse-end-date').value = '2026-10-01';
    el('btn-generate-timelapse').click();
  });
  const error = hub.getByRole('alert');
  await expect(error).toHaveText('Check the highlighted range fields.');
  await expect(latest).toHaveText('Timelapse player reloaded.');
  expect(await hub.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  expect(await error.evaluate(visible)).toBe(true);
  await expect(page.locator('#timelapse-start-date')).toBeFocused();
  await page.setViewportSize({ width: 320, height: 760 });
  await page.locator('#timelapse-start-date').evaluate(field => {
    field.scrollIntoView({ block: 'center' });
    for (let i = 0; i < 8; i++) document.getElementById('btn-reload-timelapse').click();
    document.getElementById('btn-generate-timelapse').click();
  });
  await expect(latest).toHaveText('Timelapse player reloaded.');
  expect(await error.last().evaluate(visible)).toBe(true);
  expect(await page.locator('#timelapse-start-date').evaluate(field => {
    const box = field.getBoundingClientRect();
    return field.matches(':focus-visible') && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === field &&
      box.bottom + 4 <= document.getElementById('toast-container').getBoundingClientRect().top;
  })).toBe(true);
});

for (const [width, height] of [[320, 760], [390, 844], [568, 240], [1280, 900]]) {
  test(`fresh notifications clear the active range control at ${width}px`, async ({ page }) => {
    await fixture(page);
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const hub = page.locator('#toast-container');
    const start = page.locator('#timelapse-start-date');
    const end = page.locator('#timelapse-end-date');
    const reload = async count => {
      await page.locator('#btn-reload-timelapse').evaluate((button, n) => {
        for (let i = 0; i < n; i++) button.click();
      }, count);
      await expect(hub.getByRole('status').last()).toHaveText('Timelapse player reloaded.');
    };
    const check = async field => {
      await expect(field).toBeFocused();
      expect(await field.evaluate(async el => {
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        const hub = document.getElementById('toast-container'), stack = hub.getBoundingClientRect();
        const box = el.getBoundingClientRect(), label = el.closest('label').getBoundingClientRect();
        const notice = hub.lastElementChild.getBoundingClientRect(), style = getComputedStyle(el);
        const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
        return document.activeElement === el && notice.top >= stack.top - 0.5 && notice.bottom <= stack.bottom + 0.5 &&
          (box.right + ring <= stack.left || box.bottom + ring <= stack.top || box.top - ring >= stack.bottom) &&
          (label.right <= stack.left || label.bottom <= stack.top || label.top >= stack.bottom) &&
          [0.01, 0.25, 0.5, 0.75, 0.99].every(x => document.elementFromPoint(box.left + x * box.width, box.top + box.height / 2) === el);
      })).toBe(true);
    };
    for (const count of [1, 6, 18]) {
      await page.goto('/?tab=tab-settings&settings=timelapse-capture');
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      await expect(hub.locator('.toast')).toHaveCount(0);
      for (let left = count; left > 0; left -= 6) await reload(Math.min(6, left));
      await page.evaluate(() => {
        document.getElementById('timelapse-start-date').value = '2026-10-02';
        document.getElementById('timelapse-end-date').value = '2026-10-01';
        document.getElementById('btn-generate-timelapse').click();
      });
      await expect(hub.getByRole('status')).toHaveCount(count);
      await expect(hub.getByRole('alert')).toHaveText('Check the highlighted range fields.');
      await expect(start).toHaveAttribute('aria-invalid', 'true');
      await expect(start.locator('..')).toContainText('Start date must be on or before the end date.');
      await check(start);
      if (count !== 6) continue;
      await reload(1);
      await check(start);
      for (let i = 0; i < 5 && await start.evaluate(el => document.activeElement === el); i++) await page.keyboard.press('Tab');
      await check(end);
      await page.keyboard.press('Shift+Tab');
      await check(start);
    }
  });
}

// Measure text and focus before any locator action can scroll the dialog on our behalf.
async function visibleReviewContent(locator, line = null) {
  return locator.evaluate((node, line) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = line === null ? node.getBoundingClientRect() : [...range.getClientRects()].at(line);
    if (!rect?.width || !rect.height) return false;
    let left = 0, top = 0, right = innerWidth, bottom = innerHeight;
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      const box = parent.getBoundingClientRect();
      const style = getComputedStyle(parent);
      if (style.overflowY !== 'visible') {
        top = Math.max(top, box.top + parent.clientTop);
        bottom = Math.min(bottom, box.top + parent.clientTop + parent.clientHeight);
      }
      if (style.overflowX !== 'visible') {
        left = Math.max(left, box.left + parent.clientLeft);
        right = Math.min(right, box.left + parent.clientLeft + parent.clientWidth);
      }
      // The fixed overlay is clipped to the viewport, independent of the scrolled page beneath it.
      if (style.position === 'fixed') break;
    }
    const style = getComputedStyle(node);
    const ring = node.matches(':focus-visible') ? parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset) : 0;
    return rect.top - ring >= top - 0.5 && rect.bottom + ring <= bottom + 0.5 &&
      rect.left - ring >= left - 0.5 && rect.right + ring <= right + 0.5 &&
      node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  }, line);
}

test('overflowing overwrite warning starts at the top and keeps the draft on cancellation', async ({ page }) => {
  const { requests } = await fixture(page);
  await page.goto('/?tab=tab-timeline&date=2026-11-01');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('#btn-caretaker-toggle').click();
  const note = page.locator('#txt-caretaker-note');
  await expect(note).toHaveValue('Saved note');
  await note.fill('Keep my draft');
  const save = page.locator('#btn-save-note');
  const card = page.getByRole('dialog', { name: 'Overwrite caretaker note?' });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  for (const [width, height] of [[568, 240], [320, 568]]) {
    await page.setViewportSize({ width, height });
    await save.press('Enter');
    await expect(card).toBeFocused();
    await expect.poll(() => visibleReviewContent(card.locator('h3'), 0)).toBe(true);
    await page.keyboard.press('End');
    await expect.poll(() => visibleReviewContent(card.locator('p'), -1)).toBe(true);
    await page.keyboard.press('Tab');
    const cancel = card.getByRole('button', { name: 'Keep existing note' });
    await expect(cancel).toBeFocused();
    await expect.poll(() => visibleReviewContent(cancel)).toBe(true);
    await page.keyboard.press('Enter');
    await expect(card).toBeHidden();
    await expect(save).toBeFocused();
    await expect(note).toHaveValue('Keep my draft');
  }
  expect(requests.filter(request => request.method !== 'GET')).toEqual([]);
});

async function prepareDisclosure(page, width, height) {
  const observations = await fixture(page);
  await page.setViewportSize({ width, height });
  await page.goto('/');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = '200%';
    const copy = await import('/app/features/data-protection.js');
    const trigger = document.createElement('button');
    trigger.id = 'review-trigger';
    trigger.textContent = 'Review';
    trigger.onclick = () => {
      window.showConfirmDialog({
        title: 'Create protected export?', scrollable: true, reviewLabel: 'Protected export disclosure',
        sections: copy.protectedExportDisclosureSections(), confirmLabel: 'Create protected export',
        acknowledge: { label: copy.protectedExportAcknowledgeLabel() }, variant: 'danger'
      }).then(accepted => { trigger.dataset.accepted = String(accepted); });
    };
    // Keep this fixture trigger in view without scrolling the dashboard to a
    // moving document end as the enlarged layout and fonts settle.
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:50%;left:50%;z-index:var(--z-raised)';
    host.append(trigger);
    document.body.append(host);
    trigger.focus({ preventScroll: true });
    await document.fonts.ready;
  });
  return observations;
}

async function pressAtReviewEdge(page, review, key) {
  const cardOffset = () => review.evaluate(async node => {
    const card = node.closest('.system-dialog-card');
    let previous = card.scrollTop, stable = 0;
    for (let i = 0; i < 45 && stable < 5; i++) {
      await new Promise(requestAnimationFrame);
      stable = previous === card.scrollTop ? stable + 1 : 0;
      previous = card.scrollTop;
    }
    return card.scrollTop;
  });
  const before = await cardOffset();
  await page.keyboard.press(key);
  expect(await cardOffset()).toBe(before);
  await expect(review).toBeFocused();
  expect(await visibleReviewContent(review)).toBe(true);
}

for (const [width, height] of [[568, 240], [667, 320], [390, 844], [320, 844], [320, 568], [320, 513]]) {
  test(`shared disclosure keeps text, consent and actions visible by keyboard at ${width}x${height}`, async ({ page }) => {
    const { requests, errors } = await prepareDisclosure(page, width, height);
    const review = page.getByRole('region', { name: 'Protected export disclosure' });
    const trigger = page.locator('#review-trigger');
    const gate = review.getByRole('checkbox');
    const confirm = page.locator('#system-dialog-confirm');
    const cancel = page.locator('#system-dialog-cancel');
    for (const dismiss of ['Escape', 'Enter']) {
      await expect(trigger).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(review).toBeFocused();
      expect(await review.evaluate(node => node.getBoundingClientRect().bottom <=
        node.closest('.system-dialog-card').querySelector('.system-dialog-actions').getBoundingClientRect().top)).toBe(true);
      expect(await review.evaluate(node => node.scrollTop)).toBe(0);
      await expect.poll(() => visibleReviewContent(review.locator('h4').first())).toBe(true);
      await expect.poll(() => visibleReviewContent(review.locator('p').first(), 0)).toBe(true);
      await expect(gate).not.toBeChecked();
      await expect(confirm).toBeDisabled();
      await page.keyboard.press('ArrowDown');
      await expect.poll(() => review.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
      await page.keyboard.press('End');
      await expect.poll(() => review.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
      await pressAtReviewEdge(page, review, dismiss === 'Escape' ? 'End' : 'PageDown');
      await expect.poll(() => visibleReviewContent(review.locator('label span'), -1)).toBe(true);
      if (dismiss === 'Enter') {
        await pressAtReviewEdge(page, review, 'ArrowDown');
        await page.keyboard.press('Home');
        await expect.poll(() => review.evaluate(node => node.scrollTop)).toBe(0);
        for (const key of ['Home', 'ArrowUp', 'PageUp']) await pressAtReviewEdge(page, review, key);
        await expect.poll(() => visibleReviewContent(review.locator('h4').first())).toBe(true);
      } else {
        await expect.poll(() => visibleReviewContent(review.locator('label span'))).toBe(true);
      }
      await page.keyboard.press('Tab');
      await expect(gate).toBeFocused();
      await expect(gate).not.toBeChecked();
      await expect(confirm).toBeDisabled();
      await expect.poll(() => visibleReviewContent(gate)).toBe(true);
      await expect.poll(() => visibleReviewContent(review.locator('label span'))).toBe(true);
      await page.keyboard.press('Space');
      await expect(gate).toBeChecked();
      await expect(gate).toBeFocused();
      await expect.poll(() => visibleReviewContent(gate)).toBe(true);
      await expect.poll(() => visibleReviewContent(review.locator('label span'))).toBe(true);
      await expect(confirm).toBeEnabled();
      for (const button of [cancel, confirm]) {
        await page.keyboard.press('Tab');
        await expect(button).toBeFocused();
        await expect.poll(() => visibleReviewContent(button)).toBe(true);
      }
      await page.keyboard.press('Shift+Tab');
      await expect(cancel).toBeFocused();
      await page.keyboard.press(dismiss);
      await expect(review).toBeHidden();
      await expect(trigger).toBeFocused();
      await expect(trigger).toHaveAttribute('data-accepted', 'false');
    }
    expect(requests.filter(request => request.path.startsWith('/api/backup/'))).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test('key consent keeps each link and action visible across the short layout boundary', async ({ page }) => {
  const { requests, errors } = await fixture(page);
  await page.goto('/');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  for (const height of [511, 512, 513, 568]) {
    await page.setViewportSize({ width: 320, height });
    await page.evaluate(async () => {
      document.documentElement.style.fontSize = '200%';
      const { confirmKeeperKeyStorage } = await import('/app/features/keeper-ai/key-consent.js');
      delete document.body.dataset.keyDecision;
      confirmKeeperKeyStorage({ document, showConfirmDialog: window.showConfirmDialog })
        .then(accepted => { document.body.dataset.keyDecision = String(accepted); });
    });
    const review = page.getByRole('region', { name: 'Google data use and key storage' });
    await expect(review).toBeFocused();
    await expect.poll(() => visibleReviewContent(review)).toBe(true);
    await expect.poll(() => visibleReviewContent(review.locator('h4').first(), 0)).toBe(true);
    const links = review.getByRole('link');
    await expect(links).toHaveCount(3);
    for (const target of [links.nth(0), links.nth(1), links.nth(2),
      page.locator('#system-dialog-cancel'), page.locator('#system-dialog-confirm')]) {
      await page.keyboard.press('Tab');
      await expect(target).toBeFocused();
      await expect.poll(() => visibleReviewContent(target)).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(page.locator('body')).toHaveAttribute('data-key-decision', 'false');
  }
  expect(requests.filter(request => request.method !== 'GET')).toEqual([]);
  expect(errors).toEqual([]);
});

test.describe('touch disclosure', () => {
  test.use({ hasTouch: true, reducedMotion: 'reduce' });

  test('swiping over the review reaches the actions and returns to the text', async ({ page }) => {
    const { requests, errors } = await prepareDisclosure(page, 568, 240);
    const trigger = page.locator('#review-trigger');
    await expect.poll(() => visibleReviewContent(trigger)).toBe(true);
    const opener = await trigger.boundingBox();
    await page.touchscreen.tap(opener.x + opener.width / 2, opener.y + opener.height / 2);
    const dialog = page.getByRole('dialog', { name: 'Create protected export?' });
    const review = dialog.getByRole('region', { name: 'Protected export disclosure' });
    const gate = review.getByRole('checkbox');
    const cancel = dialog.getByRole('button', { name: 'Cancel' });
    const confirm = dialog.getByRole('button', { name: 'Create protected export' });
    await expect(review).toBeFocused();
    const touch = await page.context().newCDPSession(page);
    const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
    const swipe = async (from, to) => {
      expect(await review.evaluate((node, y) => node.contains(document.elementFromPoint(innerWidth / 2, y)), from)).toBe(true);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 284, y: from }] });
      for (let step = 1; step <= 8; step++) {
        await touch.send('Input.dispatchTouchEvent', {
          type: 'touchMove', touchPoints: [{ x: 284, y: from + (to - from) * step / 8 }]
        });
        await frame();
      }
      await frame();
      await frame();
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await frame();
      await frame();
    };
    const tap = async locator => {
      await expect.poll(() => visibleReviewContent(locator)).toBe(true);
      const box = await locator.boundingBox();
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    };
    const actions = async () => {
      for (let i = 0; i < 5 && !(await visibleReviewContent(cancel) && await visibleReviewContent(confirm)); i++) {
        const box = await review.boundingBox();
        await swipe(Math.min(172, box.y + box.height - 16), 32);
      }
      await expect.poll(() => visibleReviewContent(cancel)).toBe(true);
      await expect.poll(() => visibleReviewContent(confirm)).toBe(true);
    };
    try {
      const bodyY = await page.evaluate(() => scrollY);
      const atEnd = () => review.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop <= 1);
      for (let i = 0; i < 45 && !await atEnd(); i++) await swipe(174, 46);
      expect(await atEnd()).toBe(true);
      await expect(gate).not.toBeChecked();
      await expect(confirm).toBeDisabled();
      await expect.poll(() => visibleReviewContent(review.locator('label span'))).toBe(true);
      await tap(gate);
      await expect(gate).toBeChecked();
      await expect(confirm).toBeEnabled();
      await actions();
      const offset = await review.evaluate(node => node.scrollTop);
      await swipe(52, 180);
      await expect.poll(() => review.evaluate(node => node.scrollTop)).toBeLessThan(offset);
      for (let i = 0; i < 6 && !await atEnd(); i++) await swipe(60, 26);
      await actions();
      await expect(page.locator('body')).toHaveClass(/modal-open/);
      expect(await page.evaluate(() => scrollY)).toBe(bodyY);
      await tap(cancel);
      await expect(trigger).toHaveAttribute('data-accepted', 'false');
      // Switch input methods after a fresh swipe to the actions. Consent must
      // still be explicit and keyboard focus must bring the review back.
      await tap(trigger);
      await expect(review).toBeFocused();
      for (let i = 0; i < 45 && !await atEnd(); i++) await swipe(174, 46);
      await actions();
      await expect(gate).not.toBeChecked();
      await expect(confirm).toBeDisabled();
      await page.keyboard.press('End');
      await expect.poll(() => visibleReviewContent(review)).toBe(true);
      await page.keyboard.press('Tab');
      await expect(gate).toBeFocused();
      for (const checked of [false, true]) {
        if (checked) await page.keyboard.press('Space');
        await expect(gate).toBeChecked({ checked });
        await expect.poll(() => visibleReviewContent(gate)).toBe(true);
        await expect.poll(() => visibleReviewContent(review.locator('label span'))).toBe(true);
      }
      for (const target of [cancel, confirm]) {
        await page.keyboard.press('Tab');
        await expect(target).toBeFocused();
        await expect.poll(() => visibleReviewContent(target)).toBe(true);
      }
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      expect(requests.filter(request => request.method !== 'GET')).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await touch.detach();
    }
  });
});

async function prepareStagedReview(page, width, height, scale, enabled = true) {
  const { seedTrendsWorkspace } = require('./trends-loading-helpers');
  seedTrendsWorkspace();
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const job = { id: '40000000-0000-4000-8000-000000000001', sha256: 'a'.repeat(64), mode: 'overwrite' };
  const path = `/api/backup/restore/jobs/${job.id}`;
  const preview = { archive_scope: 'selective', checksum_verified: true, files: [],
    selection: { terrariums: ['fern'], categories: ['core'] }, categories: [{ id: 'core', status: 'included' }],
    terrariums: [{ id: 'fern', name: 'Synthetic enclosure', action: 'merge' }] };
  const writes = [];
  await page.route('https://**', route => route.abort());
  await page.route('**/api/auth/status*', route => route.fulfill({ json: {
    enabled: true, authenticated: true, user: { role: 'owner', id: 'synthetic-owner' }
  } }));
  await page.route('**/api/demo/status*', route => route.fulfill({ json: { provisioned: false } }));
  await page.route('**/api/sensors/scan*', route => route.fulfill({ json: { channels: [] } }));
  await page.route('**/api/keeper-ai/**', route => route.fulfill({ json: { enabled: false, configured: false } }));
  await page.route('**/api/experimental-features*', route => route.fulfill({ json: { features: { blue_whale: enabled, keeper_ai: false } } }));
  await page.addInitScript(record => localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify(record)), job);
  await page.route('**/api/backup/**', route => {
    const request = route.request(), url = new URL(request.url()).pathname;
    if (request.method() !== 'GET') writes.push(url);
    if (url === path) return route.fulfill({ json: { ...job, status: 'uploaded' } });
    if (url === `${path}/preview`) return route.fulfill({ json: { ...job, status: 'previewed', preview } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/?tab=tab-settings&settings=data-support&section=data-protection-section');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.evaluate(size => { document.documentElement.style.fontSize = `${size}%`; }, scale);
  const review = page.locator('#btn-restore-dry-run');
  await expect(review).toBeEnabled();
  const apply = page.locator('#btn-restore-apply');
  return { apply, writes, path, job, previewButton: review };
}

for (const [width, height, scale] of [[568, 240, 100], [390, 844, 200], [320, 760, 100], [1280, 900, 100]]) {
  test(`staged restore keeps its review and actions readable at ${width}x${height} ${scale}%`, async ({ page }, info) => {
    const { apply, writes, path, job, previewButton } = await prepareStagedReview(page, width, height, scale);
    await previewButton.click();
    await expect(apply).toBeEnabled();
    await apply.press('Enter');
    const review = page.getByRole('region', { name: 'Restore confirmation details' });
    const text = review.locator('p');
    const checkFocus = async (target, stage) => {
      await expect(target).toBeFocused();
      await expect(target).toHaveCSS('outline-style', 'solid');
      await info.attach(stage, { body: await page.screenshot(), contentType: 'image/png' });
      await expect.poll(() => visibleReviewContent(target)).toBe(true);
    };
    await checkFocus(review, 'Review');
    await expect(text).toContainText(`Archive confirmation: ${job.sha256}`);
    expect(await review.evaluate(el => el.clientHeight >= parseFloat(getComputedStyle(el.firstElementChild).lineHeight) &&
      el.scrollTop === 0 && el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await expect.poll(() => visibleReviewContent(text, 0)).toBe(true);
    await page.keyboard.press('End');
    await expect.poll(() => review.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
    await expect.poll(() => visibleReviewContent(text, -1)).toBe(true);
    await checkFocus(review, 'Last line');
    for (const id of ['cancel', 'confirm']) {
      await page.keyboard.press('Tab');
      const button = page.locator(`#system-dialog-${id}`);
      await checkFocus(button, id);
      expect(await button.evaluate(el => el.offsetHeight >= 44 && el.offsetWidth >= 44)).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(apply).toBeFocused();
    await expect(apply).toBeEnabled();
    expect(writes).toEqual([`${path}/preview`]);
  });
}

for (const [enabled, destination] of [[true, 'Overview'], [false, 'Overview'], [true, 'Setup'], [true, 'Setup with draft']]) {
  test(`Forward retires staged restore consent on reaching ${destination}, backup enabled: ${enabled}`, async ({ page }) => {
    const { apply, writes, path, job, previewButton } = await prepareStagedReview(page, enabled ? 1280 : 390, enabled ? 900 : 844, 100, enabled);
    const overview = destination === 'Overview';
    if (overview) {
      await page.locator('.tab-btn[data-tab="tab-overview"]').click();
      await page.waitForURL(/tab=tab-overview/);
    } else {
      await page.evaluate(() => {
        const url = new URL(location.href);
        url.searchParams.set('settings', 'setup-hardware');
        url.searchParams.delete('section');
        history.pushState(null, '', url);
      });
    }
    await page.goBack();
    await expect(page.locator('#tab-settings')).toHaveClass(/active/);
    // Publish after Back so the notice is current at the start of Forward.
    await previewButton.click();
    await expect(apply).toBeEnabled();
    const preview = page.locator('#toast-container .toast.success').filter({ hasText: 'Restore preview ready. Review it before applying.' });
    await expect(preview).toBeVisible();
    const dirty = destination === 'Setup with draft';
    const field = page.locator('#enc-dim');
    const draft = await field.inputValue() + 'A';
    if (dirty) await field.evaluate((el, value) => {
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, draft);
    await apply.press('Enter');
    await expect(page.locator('#system-dialog-message')).toBeFocused();
    const confirm = page.locator('#system-dialog-confirm');
    if (dirty) await confirm.click();
    await expect(confirm).toHaveText(dirty ? 'Discard changes' : 'Apply restore');
    const old = await confirm.elementHandle();
    await page.evaluate(async () => {
      const { showToast } = await import('/app/core/ui-primitives.js');
      showToast('Independent result', 'info');
    });
    const other = page.locator('#toast-container [role="status"]').filter({ hasText: 'Independent result' });
    await expect(other).toBeVisible();
    expect(await preview.isVisible()).toBe(true);
    await page.goForward();
    // A refused exit leaves Settings active. Require the destination before checking consent.
    const target = overview ? '.tab-btn[data-tab="tab-overview"]' : '#settings-subpage-chip-setup-hardware';
    await expect(page.locator(target)).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    // Sample immediately. Waiting for disappearance could just observe ordinary expiry.
    expect(await preview.count()).toBe(0);
    expect(await other.isVisible()).toBe(true);
    await old.evaluate(el => el.click());
    await page.goBack();
    await expect(apply).toBeEnabled();
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('terrarium_selective_restore_job_v2')))).toMatchObject(job);
    await apply.press('Enter');
    await expect(page.locator('#system-dialog-message')).toBeFocused();
    await expect(confirm).toHaveText('Apply restore');
    await page.keyboard.press('Escape');
    await expect(apply).toBeFocused();
    expect(writes).toEqual([`${path}/preview`]);
    expect(await field.inputValue() === draft).toBe(dirty);
  });
}

function historicalSummary(selection, selectionKey) {
  const [upper, lower] = selection.meanProbes;
  const contributor = (pair, value, supportedMs) => ({
    ...pair,
    value,
    supported_ms: supportedMs,
    coverage_pct: supportedMs / SUMMARY_DAY_MS * 100,
    reason: supportedMs === SUMMARY_DAY_MS ? null : value === null ? 'no_supported_data' : 'partial_coverage'
  });
  const temperatureContributors = [contributor(upper, 22, SUMMARY_HALF_DAY_MS), contributor(lower, 28, SUMMARY_HALF_DAY_MS)];
  const humidityContributors = [contributor(upper, 65, SUMMARY_HALF_DAY_MS), contributor(lower, null, 0)];
  const metric = (name, value, count, supportedMs, min, max, minProbe, maxProbe, contributors, excluded) => ({
    value,
    unit: name === 'temperature' ? 'C' : '%RH',
    status: 'partial',
    count,
    expected: 2,
    coverage_pct: supportedMs / (2 * SUMMARY_DAY_MS) * 100,
    supported_ms: supportedMs,
    expected_ms: 2 * SUMMARY_DAY_MS,
    min,
    max,
    min_probe: minProbe,
    max_probe: maxProbe,
    contributors,
    excluded
  });
  return {
    contract_version: 'overview-sensor-summary-v1',
    terrarium_id: upper.terrarium,
    selection_key: selectionKey,
    status: 'partial',
    reason: 'insufficient_support',
    method: 'equal_probe_supported_time_means',
    source: 'server_sensor_authority',
    window: {
      start_at: '2026-10-31T12:00:00.000Z',
      end_at: '2026-11-01T12:00:00.000Z',
      duration_ms: SUMMARY_DAY_MS
    },
    metrics: {
      temperature: metric('temperature', 25, 2, SUMMARY_DAY_MS, 22, 28, upper, lower, temperatureContributors, []),
      humidity: metric('humidity', 65, 1, SUMMARY_HALF_DAY_MS, 65, 65, upper, upper, humidityContributors,
        [{ terrarium: lower.terrarium, label: lower.label, reason: 'no_supported_data' }])
    }
  };
}

for (const viewport of [{ width: 320, height: 720 }, { width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 844, height: 390 }, { width: 1440, height: 900 }]) {
  test(`feedback mean selection shared Settings, missing probes and fleet unavailable checklist ${viewport.width}x${viewport.height}`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const theme = themes[[320, 390, 768, 844, 1440].indexOf(viewport.width) % themes.length];
    const controls = await fixture(page, theme);
    const checklistRequests = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/onboarding-checklist') checklistRequests.push(request.url());
    });
    const enclosures = themes.map(name => ({ id: `example-${name}`, name: `Example ${name}`, theme: name, icon: '🌿', has_camera: true, has_sensors: true }));
    await page.route('**/api/terrariums**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      scope: 'real', default_terrarium: `example-${theme}`, needs_setup: false, terrariums: enclosures
    }) }));
    await page.goto('/?tab=tab-settings&section=dashboard-config-section');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#btn-view-setup-checklist')).toBeHidden();
    await expect(page.locator('#overview-reading-mode')).toBeEnabled();
    await expect(page.locator('#overview-reading-probe option:checked')).toContainText('Upper ledge');
    await expect(page.locator('#overview-reading-probe')).not.toContainText('Default named probe');
    await expect(page.getByRole('button', { name: 'Load probe choices', exact: true })).toHaveCount(0);
    await page.locator('#overview-reading-mode').selectOption('mean');
    await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(0);
    await page.getByRole('button', { name: 'Save reading display', exact: true }).click();
    await expect(page.locator('#overview-reading-error')).toHaveText('Choose between 1 and 64 comparable probes.');
    await page.getByLabel('Upper ledge · Recorded label: upper', { exact: true }).check();
    await page.getByLabel('Lower shelter · Recorded label: lower', { exact: true }).check();
    await expect(page.getByLabel('New probe · Recorded label: new', { exact: true })).not.toBeChecked();
    await page.locator('[data-tab="tab-overview"]').click();
    await expect(page.locator('#system-dialog-modal')).toBeVisible();
    await page.locator('#system-dialog-cancel').click();
    await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(2);
    await page.locator('#overview-reading-mode').scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('mean-picker.png'), animations: 'disabled' });
    await page.getByRole('button', { name: 'Save reading display', exact: true }).click();
    await expect(page.locator('#overview-reading-form [role="status"]')).toHaveText('Shared reading display saved.');
    expect(controls.selection()).toEqual({ mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: `example-${theme}`, label: 'upper' }, { terrarium: `example-${theme}`, label: 'lower' }] });
    const selection = controls.selection();
    const terrariumId = `example-${theme}`;
    const selectionKey = overviewSensorSummaryKey(selection);
    const summaryRequests = [];
    await page.route('**/api/overview?**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ timezone: 'UTC', items: [{
      terrarium: { id: terrariumId, name: `Example ${theme}`, theme },
      sensors: {
        status: 'available',
        probes: [
          { recorded_label: 'upper', label: 'Upper ledge', temperature_c: 28, humidity_pct: 60, observed_at: '2026-11-01T12:00:09Z', freshness: 'fresh', timestamp_basis: 'source_payload' },
          { recorded_label: 'lower', label: 'Lower shelter', temperature_c: 20, humidity_pct: null, observed_at: '2026-11-01T12:00:09Z', freshness: 'fresh', timestamp_basis: 'source_payload' }
        ],
        overview: { mode: 'mean', status: 'partial', summary_key: selectionKey, mean_probes: selection.meanProbes, probe: null }
      },
      camera: { status: 'not_configured' }, targets: { status: 'available', values: {} }
    }] }) }));
    await page.route('**/api/overview/sensor-summary**', async route => {
      const url = new URL(route.request().url());
      summaryRequests.push({ terrarium: url.searchParams.get('terrarium'), selection: url.searchParams.get('selection') });
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(historicalSummary(selection, selectionKey)) });
    });
    await page.locator('[data-tab="tab-overview"]').click();
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
    await expect(page.locator('#btn-view-setup-checklist')).toBeHidden();
    const card = page.locator(`[data-enclosure="${terrariumId}"]`);
    const temperature = card.locator('[data-summary-metric="temperature"]');
    await expect(temperature).toContainText('24 hrs Temperature Mean');
    await expect(temperature).toContainText('25°C');
    expect(checklistRequests).toEqual([]);
    expect(summaryRequests).toContainEqual({ terrarium: terrariumId, selection: selectionKey });
    await expect(temperature).toContainText(/partly available|partial/i);
    const humidity = card.locator('[data-summary-metric="humidity"]');
    await expect(humidity).toContainText('24 hrs Humidity Mean');
    await expect(humidity).toContainText('65%');
    await expect(humidity).toContainText(/partly available|partial/i);
    const historyDetails = card.locator('[data-overview-detail="history"]');
    const historySummary = historyDetails.locator(':scope > summary');
    await expect(historyDetails).not.toHaveAttribute('open', '');
    await historySummary.focus();
    await page.keyboard.press('Enter');
    await expect(historyDetails).toHaveAttribute('open', '');
    const temperatureDetails = card.locator('[data-overview-detail="temperature"]');
    await expect(temperatureDetails).not.toHaveAttribute('open', '');
    await temperatureDetails.locator('summary').click();
    await expect(temperatureDetails).toHaveAttribute('open', '');
    const temperatureBody = temperatureDetails.locator('.overview-summary-detail-body');
    await expect(temperatureBody).toBeVisible();
    await expect(temperatureBody).toContainText('2 of 2');
    await expect(temperatureBody).toContainText('50%');
    await expect(temperatureBody).toContainText('22°C');
    await expect(temperatureBody).toContainText('upper');
    await expect(temperatureBody).toContainText('28°C');
    await expect(temperatureBody).toContainText('lower');
    const humidityDetails = card.locator('[data-overview-detail="humidity"]');
    await expect(humidityDetails).not.toHaveAttribute('open', '');
    await humidityDetails.locator('summary').click();
    await expect(humidityDetails).toHaveAttribute('open', '');
    const humidityBody = humidityDetails.locator('.overview-summary-detail-body');
    await expect(humidityBody).toBeVisible();
    await expect(humidityBody).toContainText('1 of 2');
    await expect(humidityBody).toContainText('25%');
    await expect(humidityBody).toContainText('upper');
    await card.locator('.overview-probe-disclosure summary').focus();
    await page.keyboard.press('Enter');
    await expect(card.locator('.overview-probe-disclosure')).toContainText('Lower shelter');
    await historySummary.click();
    await expect(historyDetails).not.toHaveAttribute('open', '');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath('mean-overview.png'), animations: 'disabled' });
    expect(controls.errors).toEqual([]);
  });
}

test('mean saved missing cohort survives unavailable source and retry, without adding new probes', async ({ page }) => {
  const controls = await fixture(page);
  controls.setSelection({ mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: 'example-treebark', label: 'Missing saved probe' }] });
  let unavailable = true;
  await page.route('**/api/sensors/latest?**', route => unavailable ? route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }) : route.fallback());
  await page.goto('/?tab=tab-settings&section=dashboard-config-section');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Load probe choices', exact: true })).toHaveCount(0);
  await expect(page.locator('[data-reading-cohort]')).toContainText('Missing saved probe · Unavailable (saved selection)');
  await expect(page.locator('[data-reading-retry]')).toBeVisible();
  unavailable = false;
  await page.locator('[data-reading-retry]').click();
  await expect(page.locator('[data-reading-retry]')).toBeHidden();
  await expect(page.locator('#overview-reading-mode')).toBeFocused();
  await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(1);
  await expect(page.getByLabel('New probe · Recorded label: new', { exact: true })).not.toBeChecked();
  expect(controls.requests.some(request => request.method === 'POST')).toBe(false);
});

test('setup retest toast and refreshed row agree on warning, unavailable and OK evidence', async ({ page }) => {
  await fixture(page);
  let check = { id: 'sensors', label: 'Sensors', status: 'warning', check_state: 'available', summary: 'One reading needs review.' };
  let refreshed = 0;
  await page.route('**/api/setup-checks**', route => {
    const retest = new URL(route.request().url()).pathname.endsWith('/retest');
    if (!retest) refreshed++;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(retest ? check : {
      live_checks_performed: true, overall_status: check.status, global_checks: [],
      terrariums: [{ terrarium_id: 'example-treebark', name: 'Example treebark', status: check.status, capability_checks: [check] }]
    }) });
  });
  await page.goto('/?tab=tab-settings&section=setup-validation-section');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const row = page.locator('[data-setup-check-id="sensors"]');
  for (const [status, state, label, tone] of [['warning', 'available', 'Needs review', 'warning'], ['warning', 'unavailable', 'Check unavailable', 'info'], ['ok', 'available', 'OK', 'ok']]) {
    check = { ...check, status, check_state: state };
    const before = refreshed;
    await row.getByRole('button', { name: 'Retest', exact: true }).click();
    await expect(page.locator('#toast-container')).toContainText(`Sensors: ${label}`);
    const toast = page.locator('#toast-container [role="status"]').filter({ hasText: `Sensors: ${label}` });
    await expect(toast).toHaveCount(1);
    await expect(toast).toHaveClass(new RegExp(`\\b${tone === 'warning' ? 'warning' : 'info'}\\b`));
    await expect.poll(() => refreshed).toBeGreaterThan(before);
    await expect(row.locator('.setup-check-badge')).toHaveText(label);
    await expect(row).toHaveClass(new RegExp(`\\b${tone}\\b`));
    const focus = status === 'ok'
      ? page.locator('.setup-passed-checks').filter({ has: row }).locator('summary')
      : row.getByRole('button', { name: 'Retest' });
    await expect(focus).toBeFocused();
  }
});

test('failed Retest leaves recovery local; a delayed retry cannot announce another enclosure', async ({ page }) => {
  await fixture(page);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let attempts = 0;
  await page.route('**/api/setup-checks**', async route => {
    const url = new URL(route.request().url());
    const id = url.searchParams.get('terrarium');
    const check = { id: 'sensors', label: `Sensors ${id}`, status: 'warning', check_state: 'available', summary: 'Check the connection.' };
    if (url.pathname.endsWith('/retest')) {
      attempts++;
      if (attempts === 1) return route.fulfill({ status: 503, json: { error: 'Retest unavailable.' } });
      if (attempts === 2) await held;
      return route.fulfill({ json: check });
    }
    return route.fulfill({ json: { overall_status: 'warning', global_checks: [],
      terrariums: [{ terrarium_id: id, name: id, status: 'warning', capability_checks: [check] }] } });
  });
  await page.goto('/?terrarium=example-treebark&tab=tab-settings&section=setup-validation-section');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const retry = page.locator('[data-setup-check-id="sensors"] [data-action="setup-retest"]');
  const hub = page.locator('#toast-container');
  await retry.press('Enter');
  await expect(hub.getByRole('alert')).toHaveText('Retest unavailable.');
  await expect(retry).toBeEnabled();
  await retry.press('Enter');
  await expect(retry).toBeDisabled();
  await expect(page.locator('#btn-refresh-setup-validation')).toBeFocused();
  await page.locator('#terrarium-switcher').selectOption('example-wetlands', { force: true });
  await expect(retry).toHaveAttribute('data-terrarium-id', 'example-wetlands');
  const settled = page.waitForResponse(response => response.url().includes('/setup-checks/retest'));
  release();
  await settled;
  await retry.press('Enter');
  await expect(hub.getByRole('status').filter({ hasText: 'Sensors example-wetlands: Needs review' })).toHaveCount(1);
  await expect(retry).toBeFocused();
  await expect(hub).not.toContainText('Sensors example-treebark');
  expect(attempts).toBe(3);
});

for (const [width, reducedMotion] of [[320, 'reduce'], [390, 'no-preference']]) {
  test(`shared feedback wraps and announces each message once at ${width}px and doubled text`, async ({ page }, info) => {
    await fixture(page);
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion });
    await page.goto('/');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    const warning = 'Connection cancelled. Monitoring remains interrupted until you reconnect the probe.';
    const error = `Could not save. ${'W'.repeat(32)}`;
    await page.evaluate(async ({ warning, error }) => {
      document.documentElement.style.fontSize = '200%';
      const { showToast } = await import('/app/core/ui-primitives.js');
      showToast(warning, 'warning');
      showToast(error, 'danger');
    }, { warning, error });
    const hub = page.locator('#toast-container');
    await expect(hub.locator('.toast')).toHaveCount(2);
    await expect(hub).not.toHaveAttribute('aria-live');
    await expect(hub).not.toHaveAttribute('role');
    await expect(hub.getByRole('status')).toHaveText(warning);
    await expect(hub.getByRole('alert')).toHaveText(error);
    await expect(hub.locator('[role], [aria-live]')).toHaveCount(2);
    if (reducedMotion === 'reduce') {
      await expect(page.locator('.sunlight-system')).toHaveCSS('animation-name', 'none');
      await expect(hub.locator('.toast.warning')).toHaveCSS('animation-name', 'none');
    } else await expect(hub.locator('.toast.warning')).toHaveCSS('animation-name', 'slideIn');
    const metrics = await hub.evaluate(async el => {
      await Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished));
      return [...el.children].map(node => {
        const rect = node.getBoundingClientRect();
        const tone = node.classList.contains('error') ? '--accent-danger' : '--accent-warning';
        const style = getComputedStyle(node);
        const sample = document.createElement('div');
        sample.style.color = style.getPropertyValue(tone);
        el.append(sample);
        const matches = getComputedStyle(sample).color === style.borderLeftColor;
        sample.remove();
        return { matches, fits: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight && node.scrollWidth <= node.clientWidth };
      });
    });
    expect(metrics).toEqual(Array(2).fill({ matches: true, fits: true }));
    await info.attach(`Stacked messages ${width}`, { body: await page.screenshot(), contentType: 'image/png' });
    await expect(hub.locator('.toast')).toHaveCount(0, { timeout: 6000 });
  });
}

for (const [width, height] of [[568, 240], [667, 320]]) {
  test(`photo history above the day log owns Tab, Back and Escape at ${width}x${height}`, async ({ page }, info) => {
    const { requests } = await fixture(page);
    await page.setViewportSize({ width, height });
    await page.goto('/?tab=tab-timeline&date=2026-11-01');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    const photo = page.locator('#timeline-list .evidence-image-button').first();
    await photo.focus();
    await page.keyboard.press('Enter');
    const close = page.locator('#close-lightbox');
    await expect(close).toBeFocused();
    await page.goBack();
    await expect(photo).toBeFocused();
    const trigger = page.locator('#btn-caretaker-toggle');
    await trigger.focus();
    await trigger.evaluate(el => el.addEventListener('click', () => { window.dayLogOrigin = scrollY; }, { capture: true, once: true }));
    await page.keyboard.press('Enter');
    const position = await page.evaluate(() => window.dayLogOrigin);
    await expect(page.locator('body')).toHaveCSS('top', `-${position}px`);
    const note = page.locator('#txt-caretaker-note');
    await expect(note).toBeFocused();
    await expect(note).toBeInViewport({ ratio: 0.99 });
    await page.keyboard.type('Draft');
    const draft = await note.inputValue();
    for (const exit of ['Back', 'Escape']) {
      await page.goForward();
      await expect(close).toBeFocused();
      await expect(close).toBeInViewport();
      for (const key of ['Tab', 'Shift+Tab']) {
        await page.keyboard.press(key);
        await expect(close).toBeFocused();
      }
      if (exit === 'Back') await page.goBack();
      else await page.keyboard.press('Escape');
      await expect(close).toBeHidden();
      await expect(note).toBeFocused();
      await expect(note).toBeInViewport({ ratio: 0.99 });
      await expect(note).toHaveValue(draft);
      await expect(page.locator('body')).toHaveCSS('position', 'fixed');
      await expect(page.locator('body')).toHaveCSS('top', `-${position}px`);
    }
    await info.attach(`Returned day log ${width}`, { body: await page.screenshot(), contentType: 'image/png' });
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('#btn-caretaker-cancel')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('#btn-caretaker-cancel-secondary')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('#btn-caretaker-cancel')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await expect(page.locator('body')).not.toHaveClass(/modal-open/);
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(position);
    expect(requests.filter(request => request.method === 'POST')).toEqual([]);
  });
}

for (const viewport of [{ width: 320, height: 720 }, { width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 844, height: 390 }, { width: 1440, height: 900 }]) {
  test(`feedback themed photo provenance and clock controls ${viewport.width}x${viewport.height}`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const { errors } = await fixture(page);
    await page.goto('/?tab=tab-overview&date=2026-11-01');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('body')).toHaveClass(/theme-treebark/);
    expect(await page.locator('body').evaluate(el => getComputedStyle(el).getPropertyValue('--forest-light').trim())).toBe('#a9743f');
    const colors = [];
    for (const theme of themes) {
      const card = page.locator(`.overview-card.theme-${theme}`);
      colors.push(await card.evaluate(el => getComputedStyle(el).getPropertyValue('--forest-light').trim()));
      await expect(card.locator('.overview-camera .photo-details')).toHaveCount(0);
      const photo = card.locator('.overview-camera .evidence-image-button');
      await expect(photo).toHaveAccessibleName(/Open photo:.*File modified/);
      await expect(photo).toHaveAttribute('data-caption', /File modified/);
    }
    expect(new Set(colors).size).toBe(4);
    await expect(page.locator('.overview-card.theme-savannah .overview-camera > .evidence-meta')).toHaveText('Older source time');
    const photo = page.locator('.overview-card').first().locator('.overview-camera .evidence-image-button');
    await photo.focus(); await expect(photo).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#lightbox')).toBeVisible();
    await expect(page.locator('#lightbox-caption')).toContainText('File modified');
    await page.keyboard.press('Escape');
    await expect(page.locator('#lightbox')).toBeHidden();
    await expect(photo).toBeFocused();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath('feedback-overview.png'), animations: 'disabled' });
    await page.locator('[data-tab="tab-settings"]').click();
    const toggle = page.locator('#dashboard-config-section .settings-section-toggle');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    await expect(page.locator('#clock-format')).toHaveValue('12');
    await page.locator('#clock-format').selectOption('24');
    await expect(page.locator('#clock-format-status')).toContainText('saved in this browser');
    await page.locator('#clock-format').scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('feedback-clock-settings.png'), animations: 'disabled' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator('[data-tab="tab-timeline"]').click();
    await expect(page.locator('#tab-timeline')).toHaveClass(/active/);
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    await expect(page.locator('[data-event-id="camera-midnight"] time')).toHaveText('00:00:09');
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await page.evaluate(() => window.scrollTo(0, 0));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('feedback-timeline-zoom.png'), animations: 'disabled' });
    await page.emulateMedia({ forcedColors: 'active' });
    expect(await page.locator('#terrarium-logo-name').evaluate(el => getComputedStyle(el).webkitTextFillColor)).not.toBe('rgba(0, 0, 0, 0)');
    expect(errors).toEqual([]);
  });
}

test('Notes rapid toggles never reload or flash editor status; clock noon and midnight retain raw semantics', async ({ page }) => {
  const { requests, errors } = await fixture(page);
  await page.goto('/?tab=tab-timeline&date=2026-11-01');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('[data-event-id="camera-midnight"] time')).toHaveText('12:00:09 AM');
  await expect(page.locator('[data-event-id="camera-noon"] time')).toHaveText('12:00:09 PM');
  await expect(page.locator('[data-event-id="camera-noon"] time')).toHaveAttribute('datetime', '2026-11-01T12:00:09');
  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('#txt-caretaker-note')).toHaveValue('Saved note');
  await page.locator('#txt-caretaker-note').fill('Draft retained');
  await page.keyboard.press('Escape');
  const reads = requests.filter(item => item.path === '/api/caretaker-note').length;
  await page.evaluate(() => {
    window.noteFlashes = 0;
    const status = document.querySelector('#tab-timeline > [data-caretaker-note-status]');
    new MutationObserver(() => { if (!status.hidden) window.noteFlashes++; }).observe(status, { attributes: true });
  });
  for (let index = 0; index < 6; index++) await page.locator('[data-timeline-type="note"]').click();
  await expect(page.locator('[data-timeline-type="note"]')).toBeFocused();
  expect(requests.filter(item => item.path === '/api/caretaker-note').length).toBe(reads);
  expect(await page.evaluate(() => window.noteFlashes)).toBe(0);
  await expect(page.locator('#caretaker-modal')).toBeHidden();
  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('#txt-caretaker-note')).toHaveValue('Draft retained');
  expect(errors).toEqual([]);
});

test('feedback selected enclosure themes shell and header without recoloring peer cards', async ({ page }) => {
  await fixture(page);
  await page.goto('/');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const shellColors = [];
  for (const theme of themes) {
    await page.locator('#terrarium-picker-trigger').click();
    await page.locator(`[data-terrarium-id="example-${theme}"]`).click();
    await expect(page.locator('body')).toHaveClass(new RegExp(`theme-${theme}`));
    await expect(page.locator('#terrarium-logo-name')).toHaveText(`Example ${theme}`);
    shellColors.push(await page.locator('body').evaluate(el => getComputedStyle(el).getPropertyValue('--forest-light').trim()));
    await expect(page.locator('.overview-card.theme-wetlands')).toBeVisible();
    expect(await page.locator('.overview-card.theme-wetlands').evaluate(el => getComputedStyle(el).getPropertyValue('--forest-light').trim())).toBe('#3fbf9a');
    expect(await page.locator('.logo-emoji').evaluate(el => getComputedStyle(el).webkitTextFillColor)).not.toBe('rgba(0, 0, 0, 0)');
  }
  expect(new Set(shellColors).size).toBe(4);
});

test('idle actual reload only on return removes only date and does not loop', async ({ page }) => {
  await fixture(page);
  await page.clock.install();
  await page.goto('/?tab=tab-timeline&date=2026-11-01&terrarium=example-treebark&types=camera&keep=a%20b#photo');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.evaluate(() => { window.beforeIdleDocument = true; });
  await page.clock.fastForward(12 * 60 * 60 * 1000 + 1);
  expect(await page.evaluate(() => window.beforeIdleDocument)).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const navigation = page.waitForEvent('load');
  await page.clock.runFor(1500);
  await navigation;
  expect(page.url()).toContain('?tab=tab-timeline&terrarium=example-treebark&types=camera&keep=a%20b#photo');
  expect(await page.evaluate(() => window.beforeIdleDocument)).toBeUndefined();
  await page.clock.runFor(2500);
  await page.evaluate(() => { window.afterIdleDocument = true; window.dispatchEvent(new Event('focus')); });
  await page.clock.runFor(2500);
  expect(await page.evaluate(() => window.afterIdleDocument)).toBe(true);
  expect(new URL(page.url()).searchParams.has('date')).toBe(false);
});

test('idle counts real interaction, not background fetches or synthetic input', async ({ page }) => {
  await fixture(page);
  await page.clock.install();
  await page.goto('/?tab=tab-timeline&date=2026-11-01');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.clock.fastForward(3 * 60 * 60 * 1000);
  await page.locator('[data-timeline-type="note"]').click();
  await page.clock.fastForward(2 * 60 * 60 * 1000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1500);
  expect(new URL(page.url()).searchParams.has('date')).toBe(true);
  await page.evaluate(async () => { await fetch('/api/status'); document.dispatchEvent(new Event('input')); });
  // The earlier 2h idle plus this 10h is >12h since the last real click; fetch and synthetic input do not reset it.
  await page.clock.fastForward(10 * 60 * 60 * 1000 + 1);
  const navigation = page.waitForEvent('load');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1500);
  await navigation;
  expect(new URL(page.url()).searchParams.has('date')).toBe(false);
});

test('idle silently keeps a dirty historical note and dialog until explicit successful save completes', async ({ page }) => {
  const { requests } = await fixture(page);
  const mutations = () => requests.filter(request => !['GET', 'HEAD'].includes(request.method));
  await page.clock.install();
  await page.goto('/?tab=tab-timeline&date=2026-11-01&keep=yes#note');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('#btn-caretaker-toggle').click();
  await page.locator('#txt-caretaker-note').fill('Historical draft');
  expect(mutations()).toEqual([]);
  await page.clock.fastForward(12 * 60 * 60 * 1000 + 1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1500);
  await expect(page.locator('#idle-refresh-status')).toHaveCount(0);
  await expect(page.locator('#txt-caretaker-note')).toHaveValue('Historical draft');
  expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-01');
  expect(mutations()).toEqual([]);
  await page.keyboard.press('Escape');
  await page.clock.runFor(1500);
  expect(new URL(page.url()).searchParams.has('date')).toBe(true);
  await expect(page.locator('#idle-refresh-status')).toHaveCount(0);
  expect(mutations()).toEqual([]);
  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('#txt-caretaker-note')).toHaveValue('Historical draft');
  expect(mutations()).toEqual([]);
  await page.locator('#btn-save-note').click();
  await expect(page.locator('#system-dialog-confirm')).toBeVisible();
  await expect(page.locator('#system-dialog-confirm')).toHaveText('Overwrite note');
  expect(mutations()).toEqual([]);
  const saved = page.waitForRequest(request => new URL(request.url()).pathname === '/api/caretaker-note' && request.method() === 'POST');
  await page.locator('#system-dialog-confirm').click();
  expect((await saved).postDataJSON()).toEqual({ date: '2026-11-01', note: 'Historical draft' });
  await expect(page.locator('#caretaker-modal')).toBeHidden();
  expect(mutations()).toEqual([{ path: '/api/caretaker-note', method: 'POST' }]);
  // Escape, reopen, and save were trusted activity during the deferred reload; clearing the draft alone must not revive it.
  await page.clock.runFor(2000);
  expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-01');
  expect(page.url()).toContain('keep=yes#note');
  await expect(page.locator('#idle-refresh-status')).toHaveCount(0);
});
