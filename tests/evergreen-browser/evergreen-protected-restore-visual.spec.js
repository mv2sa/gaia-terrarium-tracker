const { expect, test } = require('@playwright/test');
const { expectVisualComparison } = require('../visual-comparison-helper');

// @visual baselines for the Evergreen EV-02 Phase 3 protected-restore preview panel and its
// interrupted-recovery state inside Backup & Restore. Deliberately uses deterministic route
// fixtures (a fabricated job id/preview payload, never a real archive or private resident photo)
// so these baselines never depend on the full legacy-profile export journey and never bundle any
// private data -- only the same synthetic values already used by
// `tests/frontend/protected-restore.vitest.js`.

const SHA = 'f'.repeat(64);
const PREVIEW = {
  archive_scope: 'protected_resident_profile',
  subject: { terrarium_id: 'placeholder', resident_id: 'fern', source_context_epoch: 'e'.repeat(64) },
  action: 'add_archived_resident',
  profile_action: 'write',
  media_actions: [{ slot: 'profile', action: 'write' }, { slot: 'head', action: 'no_change' }],
  omissions: [],
  exclusions: ['auth', 'account-attribution', 'care-profiles', 'pending-candidates', 'observations', 'external-camera-frames'],
  derived_index_verified: true,
  confirmation_hash: SHA
};

async function stubAssets(page) {
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await page.route('**/api/sensors/map', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ probes: [] }) }));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
}

function disableAnimations(page) {
  return page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });
}

async function openDataSupportSettings(page) {
  await page.locator('.tab-btn[data-tab="tab-settings"]').click();
  await page.locator('#settings-subpage-chip-data-support').click();
  const section = page.locator('#data-protection-section .settings-section-toggle');
  await expect(section).toHaveAttribute('aria-expanded', /^(true|false)$/);
  if (await section.getAttribute('aria-expanded') === 'false') await section.click();
  await expect(section).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#restore-archive-file')).toBeVisible();
}

// Creates a fresh (empty) terrarium, then deterministically stubs the upload-once restore job
// endpoints so the protected-restore preview panel renders without ever touching a real archive.
async function prepareProtectedPreview(page, terrariumName) {
  const created = await page.request.post('/api/terrariums', {
    data: { name: terrariumName, theme: 'tropical', hasCamera: false, hasSensors: false, occupancy: 'residentless' }
  });
  expect(created.ok()).toBeTruthy();
  const { created: terrariumId } = await created.json();
  await page.request.post('/api/safety/acceptance', { data: {} });

  await page.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await openDataSupportSettings(page);

  const preview = { ...PREVIEW, subject: { ...PREVIEW.subject, terrarium_id: terrariumId } };

  await page.route('**/api/backup/restore/dry-run', route => route.fulfill({
    status: 409,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'Protected resident restores require an upload-once restore job.', code: 'PROTECTED_RESTORE_JOB_REQUIRED' })
  }));
  await page.route('**/api/backup/restore/jobs', route => {
    if (route.request().method() !== 'POST') return route.continue();
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 'job-1', status: 'uploaded', sha256: SHA }) });
  });
  await page.route('**/api/backup/restore/jobs/job-1/preview', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ id: 'job-1', status: 'previewed', sha256: SHA, preview })
  }));

  await page.locator('#restore-archive-file').setInputFiles({ name: 'protected.zip', mimeType: 'application/zip', buffer: Buffer.from('zip-bytes') });
  await page.locator('#btn-restore-dry-run').click();
  await expect(page.locator('#protected-restore-panel')).toBeVisible();
  await expect(page.locator('#protected-restore-summary')).toContainText('fern');
  return terrariumId;
}

for (const [name, viewport] of [
  ['desktop', { width: 1280, height: 900 }],
  ['mobile', { width: 390, height: 844 }]
]) {
  test(`@visual Protected restore preview panel ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await stubAssets(page);
    await prepareProtectedPreview(page, `Protected Restore Preview ${name}`);

    // Summary/action wording that must be visibly present in this baseline.
    await expect(page.locator('#protected-restore-summary')).toContainText('This restore will:');
    await expect(page.locator('#btn-protected-restore-apply')).toBeVisible();
    await expect(page.locator('#btn-protected-restore-resume')).toBeHidden();
    await expect(page.locator('#btn-protected-restore-abort')).toBeHidden();
    await disableAnimations(page);

    await expectVisualComparison(
      page.locator('#protected-restore-panel'),
      'visual:evergreen:protected-restore-preview',
      `evergreen-protected-restore-preview-${name}.png`,
      { animations: 'disabled', maxDiffPixelRatio: 0.02 }
    );
  });

  test(`@visual Protected restore interrupted recovery ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await stubAssets(page);
    await prepareProtectedPreview(page, `Protected Restore Recovery ${name}`);

    await page.route('**/api/backup/restore/jobs/job-1/apply', route => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Protected restore was interrupted and requires recovery.', code: 'RESTORE_APPLY_INTERRUPTED' })
    }));
    await page.route('**/api/backup/restore/jobs/job-1', route => {
      if (route.request().method() !== 'GET') return route.continue();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'job-1', status: 'interrupted', checkpoint_phase: 'media:profile:started' })
      });
    });

    await page.locator('#btn-protected-restore-apply').click();
    const confirmDialog = page.locator('#system-dialog-modal');
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.locator('#system-dialog-confirm').click();

    // Recovery wording and the destructive abort action must both be genuinely visible, not just
    // present in the DOM below a captured fold.
    await expect(page.locator('#btn-protected-restore-resume')).toBeVisible();
    await expect(page.locator('#btn-protected-restore-abort')).toBeVisible();
    await expect(page.locator('#btn-protected-restore-abort')).toHaveClass(/\bdanger\b/);
    await expect(page.locator('#protected-restore-recovery')).toContainText('Restoring the profile photo');
    // Center the panel in the viewport (rather than an edge-flush scrollIntoViewIfNeeded()) so the
    // app's own sticky top bar never overlaps the captured region on either viewport size.
    await page.locator('#protected-restore-panel').evaluate(el => el.scrollIntoView({ block: 'center' }));
    await expect(page.locator('#protected-restore-recovery')).toBeInViewport();
    await expect(page.locator('#btn-protected-restore-abort')).toBeInViewport();
    await disableAnimations(page);

    await expectVisualComparison(
      page.locator('#protected-restore-panel'),
      'visual:evergreen:protected-restore-interrupted',
      `evergreen-protected-restore-interrupted-${name}.png`,
      { animations: 'disabled', maxDiffPixelRatio: 0.02 }
    );
  });
}
