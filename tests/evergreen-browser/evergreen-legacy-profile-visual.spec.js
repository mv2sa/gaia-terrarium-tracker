const fs = require('fs');
const path = require('path');
const { expect, test } = require('@playwright/test');
const { seedHistoricalReference, MINIMAL_JPEG_BASE64 } = require('./historical-reference-fixture');
const { contextEpoch, validateOccupancyAuthority } = require('../../lib/occupancy-authority');
const { expectVisualComparison } = require('../visual-comparison-helper');

// @visual baselines for the Evergreen EV-02 Phase 3 keeper UI: the populated Legacy profile modal
// (lifecycle summary, story/highlights, unchecked media catalogue) and the protected-export
// disclosure dialog (structured review + required acknowledgement checkbox). Runs on the same
// isolated Evergreen server as the other specs in this directory.


async function stubAssets(page) {
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await page.route('**/api/sensors/map', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ probes: [] }) }));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
}

async function enableExperimentalFeatures(page) {
  const response = await page.request.put('/api/experimental-features', { data: { feature: 'blue_whale', enabled: true } });
  expect(response.ok()).toBeTruthy();
}

function disableAnimations(page) {
  return page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });
}

// Seeds a second identity-reference slot (head) alongside the profile photo written by
// seedHistoricalReference, so the shared viewer can be reopened on a genuinely different original.
function seedSecondReference(terrarium, residentId) {
  const root = path.join(__dirname, '..', '.tmp', 'evergreen-browser', 'notes', terrarium);
  const baselinePath = path.join(root, 'enclosure_baseline.json');
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const resident = baseline.residents.find(item => item.id === residentId);
  if (!resident) throw new Error('Expected fixture resident');
  const relative = `residents/${residentId}/head.jpg`;
  resident.reference_photos = { ...resident.reference_photos, head: relative };
  baseline.context_epoch = contextEpoch(baseline);
  if (!validateOccupancyAuthority(baseline).valid) throw new Error('Invalid fixture authority');
  fs.writeFileSync(path.join(root, relative), Buffer.from(MINIMAL_JPEG_BASE64, 'base64'));
  fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2));
}

// Creates a fresh terrarium with one archived resident that has a profile photo and a saved
// legacy profile (story + one highlight), then opens its Legacy profile modal. Returns the
// terrarium id. When `secondReference` is set, a second (head) identity-reference slot is seeded
// so the viewer can be opened on two distinct originals in sequence.
async function prepareOpenLegacyProfileModal(page, name, { secondReference = false } = {}) {
  const created = await page.request.post('/api/terrariums', {
    data: { name, theme: 'tropical', hasCamera: false, hasSensors: false, occupancy: 'residentless' }
  });
  expect(created.ok()).toBeTruthy();
  const { created: terrariumId } = await created.json();

  await enableExperimentalFeatures(page);
  await page.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await page.locator('.tab-btn[data-tab="tab-settings"]').click();
  await page.locator('#settings-subpage-chip-residents-care').click();

  await page.locator('#btn-add-resident').click();
  await page.locator('#lifecycle-create-name').fill('Fern');
  await page.locator('#lifecycle-create-species').fill('Phelsuma grandis');
  await page.locator('#resident-lifecycle-modal-submit').click();
  await expect(page.locator('#resident-lifecycle-modal')).toBeHidden();

  const residentId = await page.locator('#resident-roster .resident-card').getAttribute('data-resident-id');
  seedHistoricalReference(terrariumId, residentId);
  if (secondReference) seedSecondReference(terrariumId, residentId);
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('.tab-btn[data-tab="tab-settings"]').click();
  await page.locator('#settings-subpage-chip-residents-care').click();
  await page.locator('#resident-roster [data-resident-field="origin"]').fill('Synthetic origin');
  await page.locator('#btn-save-baseline').click();
  await expect(page.getByText('Enclosure baseline configuration saved successfully!')).toBeVisible();

  await page.locator('.resident-archive').first().click();
  await page.locator('#lifecycle-archive-reason').selectOption('rehomed');
  await page.locator('#resident-lifecycle-modal-submit').click();
  await expect(page.locator('#resident-lifecycle-modal')).toBeHidden();

  await page.locator('.resident-card-archived .resident-legacy-profile').click();
  const legacyModal = page.locator('#legacy-profile-modal');
  await expect(legacyModal).toBeVisible();
  await expect(page.locator('#legacy-profile-editor')).toBeVisible();
  await expect(page.locator('.legacy-profile-media-item').first()).toBeVisible();

  await page.locator('#legacy-profile-story').fill('Fern was a calm, curious gecko who loved basking under the lamp.');
  await page.locator('#btn-add-legacy-highlight').click();
  const row = page.locator('.legacy-profile-highlight-row').first();
  await row.locator('[data-highlight-field="date"]').fill('2024-03-01');
  await row.locator('[data-highlight-field="text"]').fill('First successful shed observed.');
  const saveResponse = page.waitForResponse(response => response.url().includes('/profile?terrarium=') && response.request().method() === 'PUT');
  await page.locator('#btn-save-legacy-profile').click();
  await saveResponse;
  await expect(page.locator('#legacy-profile-save-state')).toContainText('Saved');

  return terrariumId;
}

for (const [name, viewport] of [
  ['desktop', { width: 1280, height: 900 }],
  ['mobile', { width: 390, height: 844 }]
]) {
  test(`@visual Legacy profile modal populated with story, highlight, and media catalogue ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await stubAssets(page);
    await prepareOpenLegacyProfileModal(page, `Legacy Visual ${name}`);
    await disableAnimations(page);
    // Filling the story/highlight fields in sequence can leave the modal's own internal scroll
    // region mid-scroll (following the last focused field); reset it so the screenshot always
    // starts from the top (lifecycle summary) rather than an arbitrary scroll position.
    await page.locator('#legacy-profile-modal-body').evaluate(el => { el.scrollTop = 0; });
    await page.mouse.move(0, 0);

    await expectVisualComparison(
      page.locator('#legacy-profile-modal .legacy-profile-modal-card'),
      'visual:evergreen:legacy-profile-modal',
      `evergreen-legacy-profile-modal-${name}.png`,
      { animations: 'disabled', maxDiffPixelRatio: 0.02 }
    );
  });

  test(`@visual Protected export disclosure dialog with required acknowledgement ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await stubAssets(page);
    await prepareOpenLegacyProfileModal(page, `Legacy Export Visual ${name}`);
    await page.locator('.legacy-profile-media-item input[type="checkbox"]').check();
    await page.locator('#btn-create-protected-export').click();
    const dialog = page.locator('#system-dialog-modal');
    await expect(dialog).toBeVisible();
    const acknowledge = dialog.locator('.system-dialog-acknowledge');
    // The disclosure's review body is its own bounded, independently scrollable region (title and
    // actions stay pinned outside it) -- on a short mobile viewport the five required disclosure
    // sections push the acknowledgement checkbox below the initial scroll position. Scrolling it
    // into view here proves the checkbox is genuinely reachable/visible rather than merely present
    // below the captured fold; this is a no-op on desktop, where it already fits without scrolling.
    await acknowledge.scrollIntoViewIfNeeded();
    await expect(acknowledge).toBeVisible();
    await expect(acknowledge.locator('input[type="checkbox"]')).toBeInViewport();
    await disableAnimations(page);

    await expectVisualComparison(
      dialog.locator('.system-dialog-card'),
      'visual:evergreen:protected-export-disclosure',
      `evergreen-protected-export-disclosure-${name}.png`,
      { animations: 'disabled', maxDiffPixelRatio: 0.02 }
    );
  });
}

// The media catalogue's image button shows the thumbnail and opens the full-resolution original
// in the shared lightbox, which must paint ABOVE the still-open profile modal -- not merely be
// present in the DOM. `toBeVisible()` cannot catch occlusion, so this test asserts the topmost
// element at the lightbox image and close-button centers is genuinely inside #lightbox, then
// proves the close button is clickable. Escape must also close only the lightbox and return focus
// to the image button; the export checkbox stays an independent control.
test('media thumbnail opens the original in the lightbox above the profile modal', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await stubAssets(page);
  await prepareOpenLegacyProfileModal(page, 'Legacy Lightbox Stacking');

  const imageButton = page.locator('.legacy-profile-media-item [data-evidence-original]').first();
  await expect(imageButton).toBeVisible();
  // The checkbox is a separate, independently labelled control, never inside the image button.
  await expect(imageButton.locator('input[type="checkbox"]')).toHaveCount(0);
  await expect(page.locator('.legacy-profile-media-item .legacy-profile-media-select input[type="checkbox"]')).toHaveCount(1);

  const thumbnailSrc = await imageButton.locator('img').getAttribute('src');
  const originalUrl = await imageButton.getAttribute('data-evidence-original');
  expect(thumbnailSrc).toBeTruthy();
  expect(originalUrl).toBeTruthy();
  expect(thumbnailSrc).not.toBe(originalUrl);

  await imageButton.click();
  const lightbox = page.locator('#lightbox');
  await expect(lightbox).toBeVisible();
  await expect(page.locator('#lightbox-img')).toHaveAttribute('src', originalUrl);
  await expect(page.locator('#lightbox-img')).toBeVisible();
  await expect(page.locator('#legacy-profile-modal')).toBeVisible();
  await expect(page.locator('body')).toHaveClass(/modal-open/);

  // Real stacking check: the topmost element at the lightbox image center and at the close-button
  // center must resolve inside #lightbox, not the profile modal painting behind it.
  const topmostInsideLightbox = selector => page.evaluate((sel) => {
    const target = document.querySelector(sel);
    const rect = target.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const lightboxEl = document.getElementById('lightbox');
    return {
      inside: !!(hit && lightboxEl.contains(hit)),
      hit: hit ? (hit.id || hit.className || hit.tagName) : null
    };
  }, selector);

  const imageHit = await topmostInsideLightbox('#lightbox-img');
  expect(imageHit.inside, `lightbox image center is occluded by: ${imageHit.hit}`).toBe(true);
  const closeHit = await topmostInsideLightbox('#close-lightbox');
  expect(closeHit.inside, `lightbox close button center is occluded by: ${closeHit.hit}`).toBe(true);

  // The close button is genuinely clickable (not just visible), and closes only the lightbox.
  await page.locator('#close-lightbox').click();
  await expect(lightbox).toBeHidden();
  await expect(page.locator('#legacy-profile-modal')).toBeVisible();
  await expect(imageButton).toBeFocused();

  // Escape is the other close path: reopen and confirm it also closes only the lightbox.
  await imageButton.click();
  await expect(lightbox).toBeVisible();
  await expect(page.locator('#legacy-profile-modal')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(lightbox).toBeHidden();
  // Only the lightbox closed; the profile modal is still open and focus returned to its image button.
  await expect(page.locator('#legacy-profile-modal')).toBeVisible();
  await expect(imageButton).toBeFocused();
});

// Reopening the shared viewer must never paint the previously opened original while the next one
// decodes. This opens one legacy-profile reference, closes it, then opens a second, distinct one
// whose response is deliberately delayed, and asserts on the element's src/hidden state (never
// timing-sensitive pixels) that the stale URL is not the rendered source in that window.
test('media thumbnail opens the original without flashing the previously opened photo', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await stubAssets(page);
  await prepareOpenLegacyProfileModal(page, 'Legacy Stale Media', { secondReference: true });

  const buttons = page.locator('.legacy-profile-media-item [data-evidence-original]');
  await expect(buttons).toHaveCount(2);
  const firstButton = buttons.nth(0);
  const secondButton = buttons.nth(1);
  const firstOriginal = await firstButton.getAttribute('data-evidence-original');
  const secondOriginal = await secondButton.getAttribute('data-evidence-original');
  expect(firstOriginal).toBeTruthy();
  expect(secondOriginal).toBeTruthy();
  expect(firstOriginal).not.toBe(secondOriginal);

  const lightbox = page.locator('#lightbox');
  const lightboxImg = page.locator('#lightbox-img');

  await firstButton.click();
  await expect(lightbox).toBeVisible();
  await expect(lightboxImg).toHaveAttribute('src', firstOriginal);
  await expect(lightboxImg).toBeVisible();

  // Close clears the image state, so the first original cannot linger into the next open.
  await page.locator('#close-lightbox').click();
  await expect(lightbox).toBeHidden();
  expect(await lightboxImg.getAttribute('src')).toBeNull();

  // Hold the second original's response behind a test-controlled gate so the pre-load window is
  // observable and asserted deterministically, with no timing-based delay.
  const secondAbsolute = new URL(secondOriginal, page.url()).href;
  let releaseSecond;
  const secondGate = new Promise(resolve => { releaseSecond = resolve; });
  await page.route(url => url.href === secondAbsolute, async route => {
    await secondGate;
    await route.continue();
  });

  await secondButton.click();
  await expect(lightbox).toBeVisible();
  // The new original is requested immediately but stays hidden until it has actually loaded; the
  // previously opened URL is never the rendered source while that is pending.
  try {
    await expect(lightboxImg).toHaveAttribute('src', secondOriginal);
    await expect(lightboxImg).toBeHidden();
    expect(await lightboxImg.getAttribute('src')).not.toBe(firstOriginal);
    await expect(page.locator('.lightbox-media-loading')).toBeVisible();
  } finally {
    releaseSecond();
  }

  await expect(lightboxImg).toBeVisible();
  await expect(lightboxImg).toHaveAttribute('src', secondOriginal);
});

// Short-landscape phones (DESIGN.md responsive contract): the disclosure dialog must keep its
// title and actions reachable and the acknowledgement checkbox scrollable-into-view even in the
// tightest common viewport, not just portrait mobile/desktop above.
test('@visual Protected export disclosure dialog stays usable at short-landscape', async ({ page }) => {
  await page.setViewportSize({ width: 812, height: 375 });
  await stubAssets(page);
  await prepareOpenLegacyProfileModal(page, 'Legacy Export Visual short-landscape');
  await page.locator('.legacy-profile-media-item input[type="checkbox"]').check();
  await page.locator('#btn-create-protected-export').click();
  const dialog = page.locator('#system-dialog-modal');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#system-dialog-title')).toBeVisible();
  const acknowledge = dialog.locator('.system-dialog-acknowledge');
  await acknowledge.scrollIntoViewIfNeeded();
  await expect(acknowledge.locator('input[type="checkbox"]')).toBeInViewport();
  await acknowledge.locator('input[type="checkbox"]').check();
  await expect(dialog.locator('#system-dialog-confirm')).toBeEnabled();
  await expect(dialog.locator('.system-dialog-actions')).toBeVisible();
});

// Browser back/forward closes the viewer through popstate rather than `closeImageLightbox`, so the
// close button and the back button (popstate) must both run the same media reset -- otherwise the
// last original stays decoded in the hidden modal, the loading placeholder can stay visible, and
// #lightbox.dataset.imageUrl stays stale. The jsdom test asserts the handler's DOM writes; this
// browser test proves the real back button performs that reset end to end (the greppable prefix
// keeps it in the same run as the other original-opening journeys).
test('media thumbnail opens the original then browser back resets the viewer media state', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await stubAssets(page);
  await prepareOpenLegacyProfileModal(page, 'Legacy Popstate Reset');

  const imageButton = page.locator('.legacy-profile-media-item [data-evidence-original]').first();
  await expect(imageButton).toBeVisible();
  const originalUrl = await imageButton.getAttribute('data-evidence-original');
  expect(originalUrl).toBeTruthy();

  // The viewer is genuinely open on the original before the back-button close.
  await imageButton.click();
  const lightbox = page.locator('#lightbox');
  const lightboxImg = page.locator('#lightbox-img');
  const shell = page.locator('#lightbox-image-shell');
  await expect(lightbox).toBeVisible();
  await expect(lightboxImg).toBeVisible();
  await expect(lightboxImg).toHaveAttribute('src', originalUrl);
  expect(await lightbox.getAttribute('data-image-url')).toBe(originalUrl);

  // Browser back (popstate) must reset the media exactly like the close button does.
  await page.goBack();

  await expect(lightbox).toBeHidden();
  await expect(lightboxImg).toBeHidden();
  expect(await lightboxImg.getAttribute('src')).toBeNull();
  await expect(page.locator('.lightbox-media-loading')).toBeHidden();
  expect(await shell.getAttribute('aria-busy')).toBeNull();
  expect(await lightbox.getAttribute('data-image-url')).toBe('');

  // Only the viewer closed; the profile modal it opened above stays put.
  await expect(page.locator('#legacy-profile-modal')).toBeVisible();
});

// #791 at the narrowest common phone width (320px): the legacy profile modal must not push its card
// or its media list wider than the viewport, and the header close control must stay a real >=44x44
// touch target. Layout assertions only (no screenshot baseline).
test('#791 legacy profile modal card and media list fit a 320px viewport with an at least 44px close target', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await stubAssets(page);
  await prepareOpenLegacyProfileModal(page, 'Legacy 320 Overflow');

  const modal = page.locator('#legacy-profile-modal');
  await expect(modal).toBeVisible();
  await disableAnimations(page);

  // The header close control must stay a real >=44x44 touch target at this width.
  const closeBox = await page.locator('#legacy-profile-modal-close').boundingBox();
  expect(closeBox).toBeTruthy();
  expect(closeBox.width, 'close target width').toBeGreaterThanOrEqual(44);
  expect(closeBox.height, 'close target height').toBeGreaterThanOrEqual(44);

  // No horizontal overflow: the card and the media list must both stay within their own boxes at
  // the narrowest common phone width. A grid/row item that cannot shrink shows up here as
  // scrollWidth > clientWidth and, because the card clips, as a cut-off selection control.
  const metrics = await page.evaluate(() => {
    const read = el => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
    return {
      card: read(document.querySelector('#legacy-profile-modal .legacy-profile-modal-card')),
      list: read(document.getElementById('legacy-profile-media-list'))
    };
  });
  expect(metrics.card.scrollWidth, 'modal card overflows horizontally').toBeLessThanOrEqual(metrics.card.clientWidth);
  expect(metrics.list.scrollWidth, 'media list overflows horizontally').toBeLessThanOrEqual(metrics.list.clientWidth);
});
