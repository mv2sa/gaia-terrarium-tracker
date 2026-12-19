const fs = require('fs');
const path = require('path');
const { chromium, expect, test } = require('@playwright/test');
const yauzl = require('yauzl');
const { seedHistoricalReference, MINIMAL_JPEG_BASE64 } = require('./historical-reference-fixture');

let historicalPhotoPath;
let historicalResidentId;

function zipPhotoBytes(filename) {
  return new Promise((resolve, reject) => yauzl.open(filename, { lazyEntries: true }, (error, zip) => {
    if (error) return reject(error);
    const photos = [];
    zip.on('error', reject);
    zip.on('end', () => resolve(photos));
    zip.on('entry', entry => {
      if (!entry.fileName.endsWith('.jpg')) return zip.readEntry();
      zip.openReadStream(entry, (error, stream) => {
        if (error) { zip.close(); reject(error); return; }
        const chunks = [];
        stream.on('error', reject);
        stream.on('data', chunk => chunks.push(chunk));
        stream.on('end', () => { photos.push({ name: entry.fileName, bytes: Buffer.concat(chunks) }); zip.readEntry(); });
      });
    });
    zip.readEntry();
  }));
}

// Evergreen EV-02 Phase 3 keeper journey: an archived resident's optional legacy profile, explicit
// identity-reference media selection, the protected-export disclosure/job/download flow, and the
// protected restore preview/apply/interrupted-recovery flow through the existing upload-once
// restore job. Runs on the same isolated Evergreen browser server as the other specs in this
// directory (playwright.evergreen.config.js), creating its own fresh terrarium/resident so it
// never depends on fixtures seeded for the other spec files.

// The classic minimal 1x1 JPEG used across this project's fixtures -- a real, valid, tiny JPEG
// (not a fake magic-byte-only stub), so both the upload route's JPEG check and the protected
// export's own JPEG-signature verification pass without needing a checked-in private photo.

async function stubExternalAssets(context) {
  await context.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await context.route('**/api/sensors/map', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ probes: [] }) }));
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await context.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
}

async function openResidentsCareSettings(page) {
  await page.locator('.tab-btn[data-tab="tab-settings"]').click();
  await page.locator('#settings-subpage-chip-residents-care').click();
  await expect(page.locator('#resident-roster')).toBeVisible();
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

async function enableExperimentalFeatures(page) {
  const response = await page.request.put('/api/experimental-features', { data: { feature: 'blue_whale', enabled: true } });
  expect(response.ok()).toBeTruthy();
}

test.describe.configure({ mode: 'serial' });
let browser;
let context;
let page;
let terrariumId;
let downloadedArchivePath;

test.beforeAll(async () => {
  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  await stubExternalAssets(context);
  page = await context.newPage();

  const created = await page.request.post('/api/terrariums', {
    data: { name: 'Legacy Profile Journey', theme: 'tropical', hasCamera: false, hasSensors: false, occupancy: 'residentless' }
  });
  expect(created.ok()).toBeTruthy();
  ({ created: terrariumId } = await created.json());
});

test.afterAll(async () => {
  await context.close();
  await browser.close();
  if (downloadedArchivePath) fs.rmSync(downloadedArchivePath, { force: true });
});

test('an archived resident gains a legacy profile, selected identity-reference media, and a downloadable protected export', async () => {
  const browserErrors = [];
  page.on('console', message => {
    if (message.type() !== 'error') return;
    browserErrors.push(`console: ${message.text()}`);
  });
  page.on('pageerror', error => browserErrors.push(`page: ${error.message}`));

  await enableExperimentalFeatures(page);
  await page.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await openResidentsCareSettings(page);

  // Add an active resident, give it a profile reference photo while still active (archived cards
  // never expose an upload control), then archive it.
  await page.locator('#btn-add-resident').click();
  const lifecycleModal = page.locator('#resident-lifecycle-modal');
  await expect(lifecycleModal).toBeVisible();
  await page.locator('#lifecycle-create-name').fill('Fern');
  await page.locator('#lifecycle-create-species').fill('Phelsuma grandis');
  await page.locator('#resident-lifecycle-modal-submit').click();
  await expect(lifecycleModal).toBeHidden();
  await expect(page.locator('#resident-roster [data-resident-field="name"]')).toHaveValue('Fern');

  historicalResidentId = await page.locator('#resident-roster .resident-card').getAttribute('data-resident-id');
  historicalPhotoPath = seedHistoricalReference(terrariumId, historicalResidentId);
  await page.reload({ waitUntil: 'networkidle' });
  await openResidentsCareSettings(page);
  await expect(page.locator('.resident-photo-input')).toHaveCount(0);
  // An ordinary retained Settings save must preserve the historical media reference.
  await page.locator('#resident-roster [data-resident-field="origin"]').fill('Synthetic origin');
  await page.locator('#btn-save-baseline').click();
  await expect(page.getByText('Enclosure baseline configuration saved successfully!')).toBeVisible();

  await page.locator('.resident-archive').first().click();
  await expect(lifecycleModal).toBeVisible();
  await page.locator('#lifecycle-archive-reason').selectOption('rehomed');
  await page.locator('#resident-lifecycle-modal-submit').click();
  await expect(lifecycleModal).toBeHidden();

  await expect(page.locator('#resident-roster-archived-section')).toBeVisible();
  const archivedCard = page.locator('.resident-card-archived');
  await expect(archivedCard).toContainText('Fern');
  await expect(archivedCard).toContainText('Rehomed');

  // Open the Legacy profile modal and confirm the read-only lifecycle summary.
  await archivedCard.locator('.resident-legacy-profile').click();
  const legacyModal = page.locator('#legacy-profile-modal');
  await expect(legacyModal).toBeVisible();
  await expect(page.locator('#legacy-profile-lifecycle-summary')).toContainText('Rehomed');
  await expect(page.locator('#legacy-profile-lifecycle-summary')).toContainText('detached from active enclosure targets');
  await expect(page.locator('#legacy-profile-editor')).toBeVisible();

  // Story + a dated highlight, clearly labeled apart from the lifecycle dates above.
  await page.locator('#legacy-profile-story').fill('Fern was a calm, curious gecko who loved basking under the lamp.');
  await page.locator('#btn-add-legacy-highlight').click();
  await expect(page.locator('.legacy-profile-highlight-row')).toHaveCount(1);
  const highlightRow = page.locator('.legacy-profile-highlight-row').first();
  await expect(highlightRow.locator('label').first()).toContainText('Highlight date');
  await highlightRow.locator('[data-highlight-field="date"]').fill('2024-03-01');
  await highlightRow.locator('[data-highlight-field="text"]').fill('First successful shed observed.');

  const saveResponse = page.waitForResponse(response => response.url().includes('/profile?terrarium=') && response.request().method() === 'PUT');
  await page.locator('#btn-save-legacy-profile').click();
  const saved = await saveResponse;
  expect(saved.ok()).toBeTruthy();
  await expect(page.locator('#legacy-profile-save-state')).toContainText('Saved');

  // Media catalogue: only the uploaded Profile slot, unchecked by default.
  const mediaItem = page.locator('.legacy-profile-media-item', { hasText: 'Profile' });
  await expect(mediaItem).toBeVisible();
  await expect(mediaItem.locator('input[type="checkbox"]')).not.toBeChecked();
  await mediaItem.locator('input[type="checkbox"]').check();

  // One primary CTA per modal state: Save legacy profile stays the editor's sole primary action
  // while Create protected export is secondary in the same visible view; the disclosure dialog
  // that follows is the distinct final-confirmation state where its own Confirm becomes the sole
  // primary action, a required native checkbox, and every required disclosure point.
  await expect(page.locator('#btn-save-legacy-profile')).toHaveClass(/\bprimary\b/);
  await expect(page.locator('#btn-create-protected-export')).not.toHaveClass(/\bprimary\b/);
  await page.locator('#btn-create-protected-export').click();
  const systemDialog = page.locator('#system-dialog-modal');
  await expect(systemDialog).toBeVisible();
  await expect(systemDialog).toContainText('not encrypted');
  await expect(systemDialog).toContainText('auth, account-attribution, care-profiles, pending-candidates, observations, external-camera-frames');
  const confirmBtn = systemDialog.locator('#system-dialog-confirm');
  // This is a destructive/irreversible disclosure, so the dialog's sole emphasized action is
  // styled `.danger` (not `.primary`) -- either way it is the one and only emphasized action in
  // this view; the paired Cancel stays plain secondary.
  await expect(confirmBtn).toHaveClass(/\bdanger\b/);
  await expect(systemDialog.locator('#system-dialog-cancel')).not.toHaveClass(/\b(primary|danger)\b/);
  await expect(confirmBtn).toBeDisabled();
  await systemDialog.locator('.system-dialog-acknowledge input[type="checkbox"]').check();
  await expect(confirmBtn).toBeEnabled();

  await confirmBtn.click();

  // Create protected export only reveals a secondary "Download protected archive" link once the
  // job is genuinely ready -- it never auto-triggers a browser download, and the status/toast say
  // exactly "ready", never "started", until the keeper actually clicks the link.
  const downloadLink = page.locator('#legacy-profile-export-download');
  await expect(downloadLink).toBeVisible({ timeout: 20000 });
  await expect(page.locator('#legacy-profile-export-status')).toContainText('Protected archive ready.');
  await expect(page.locator('#legacy-profile-export-status')).not.toContainText('Download started');
  await expect(page.locator('.toast').filter({ hasText: 'Protected archive ready.' })).toBeVisible();

  const downloadPromise = page.waitForEvent('download');
  await downloadLink.click();
  const download = await downloadPromise;
  downloadedArchivePath = path.join(require('os').tmpdir(), `evergreen-legacy-profile-${Date.now()}.zip`);
  await download.saveAs(downloadedArchivePath);
  expect(fs.existsSync(downloadedArchivePath)).toBe(true);
  expect(fs.statSync(downloadedArchivePath).size).toBeGreaterThan(0);
  const exportedPhotos = await zipPhotoBytes(downloadedArchivePath);
  expect(exportedPhotos).toHaveLength(1);
  expect(exportedPhotos[0].bytes.equals(Buffer.from(MINIMAL_JPEG_BASE64, 'base64'))).toBe(true);
  expect(fs.readFileSync(historicalPhotoPath).equals(exportedPhotos[0].bytes)).toBe(true);
  await expect(page.locator('#legacy-profile-export-status')).toContainText('Download started');
  await expect(page.locator('.toast').filter({ hasText: 'Download started.' })).toBeVisible();

  await page.locator('#legacy-profile-modal-close').click();
  await expect(legacyModal).toBeHidden();

  expect(browserErrors).toEqual([]);
});

test('Backup & Restore detects the protected archive, previews it in keeper language, and applies it', async () => {
  const browserErrors = [];
  page.on('console', message => { if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`); });
  page.on('pageerror', error => browserErrors.push(`page: ${error.message}`));
  expect(downloadedArchivePath && fs.existsSync(downloadedArchivePath)).toBe(true);

  await enableExperimentalFeatures(page);
  await openDataSupportSettings(page);
  await page.locator('#restore-archive-file').setInputFiles(downloadedArchivePath);
  await page.locator('#btn-restore-dry-run').click();

  const protectedPanel = page.locator('#protected-restore-panel');
  await expect(protectedPanel).toBeVisible();
  await expect(page.locator('#btn-restore-apply')).toBeHidden();
  const summary = page.locator('#protected-restore-summary');
  await expect(summary).toContainText(terrariumId);
  await expect(summary).toContainText('fern');
  await expect(summary).toContainText('chronology matches its source data');
  await expect(summary).not.toContainText('plan_hash');

  // The real job id/archive hash this upload-once job was actually assigned -- reload rehydration
  // verifies the persisted pointer against these exact fields on the real GET-by-id response, so
  // the interrupted-status stub below must echo them back rather than an arbitrary placeholder.
  const persistedJob = await page.evaluate(() => JSON.parse(localStorage.getItem('terrarium_protected_restore_job_v1')));
  expect(persistedJob?.jobId).toBeTruthy();
  expect(persistedJob?.sha256).toMatch(/^[0-9a-f]{64}$/);

  // Deterministically stub one interrupted apply attempt (rather than trying to induce a real
  // mid-write crash in a browser journey) to prove the Resume/Abort recovery UI renders real,
  // translated keeper wording -- then let the retry go through for real.
  let applyAttempts = 0;
  await page.route('**/api/backup/restore/jobs/*/apply', async route => {
    applyAttempts += 1;
    if (applyAttempts === 1) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Protected restore was interrupted and requires recovery.', code: 'RESTORE_APPLY_INTERRUPTED' })
      });
      return;
    }
    await route.continue();
  });
  await page.route('**/api/backup/restore/jobs/*', async (route, request) => {
    if (request.method() !== 'GET') return route.continue();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: persistedJob.jobId, status: 'interrupted', sha256: persistedJob.sha256, checkpoint_phase: 'media:profile:started' })
    });
  });

  await page.locator('#btn-protected-restore-apply').click();
  const confirmDialog = page.locator('#system-dialog-modal');
  await expect(confirmDialog).toBeVisible();
  await expect(confirmDialog).toContainText(/[0-9a-f]{64}/);
  await confirmDialog.locator('#system-dialog-confirm').click();

  await expect(page.locator('#btn-protected-restore-resume')).toBeVisible();
  await expect(page.locator('#btn-protected-restore-abort')).toBeVisible();
  await expect(page.locator('#protected-restore-recovery')).toContainText('Restoring the profile photo');

  // Reload recovery: a genuine browser reload mid-interruption must rehydrate this exact panel
  // from the durably persisted job id/archive hash (localStorage) plus the existing GET-by-id
  // status endpoint -- never a scripted client-side shortcut, and never a new list/discovery call.
  // The interrupted-status/apply route stubs above are still active (Playwright page routes
  // survive a reload of the same page).
  await page.reload({ waitUntil: 'networkidle' });
  await openDataSupportSettings(page);
  await expect(page.locator('#protected-restore-panel')).toBeVisible();
  await expect(page.locator('#btn-protected-restore-resume')).toBeVisible();
  await expect(page.locator('#btn-protected-restore-abort')).toBeVisible();
  await expect(page.locator('#protected-restore-recovery')).toContainText('Restoring the profile photo');

  await page.unroute('**/api/backup/restore/jobs/*/apply');
  await page.unroute('**/api/backup/restore/jobs/*');

  await page.locator('#btn-protected-restore-resume').click();
  const resumeConfirm = page.locator('#system-dialog-modal');
  await expect(resumeConfirm).toBeVisible();
  await resumeConfirm.locator('#system-dialog-confirm').click();

  await expect(page.locator('.toast').filter({ hasText: 'Protected restore applied' })).toBeVisible();
  await expect(page.locator('#btn-protected-restore-resume')).toBeHidden();
  expect(fs.readFileSync(historicalPhotoPath).equals(Buffer.from(MINIMAL_JPEG_BASE64, 'base64'))).toBe(true);
  const restoredBaseline = await (await page.request.get(`/api/baseline?terrarium=${terrariumId}`)).json();
  expect(restoredBaseline.data.residents.find(item => item.id === historicalResidentId)).toMatchObject({ id: historicalResidentId, name: 'Fern', active: false, photo: `residents/${historicalResidentId}/profile.jpg` });

  // The two accepted console entries are the deliberately-stubbed interrupted apply response
  // above (409/500), proving the recovery UI reacts to a real failed request rather than a
  // scripted client-side shortcut.
  const unexpectedErrors = browserErrors.filter(message => !message.includes('409') && !message.includes('500'));
  expect(unexpectedErrors).toEqual([]);
});

test('an interrupted protected restore can be aborted and rolled back instead of resumed', async () => {
  expect(downloadedArchivePath && fs.existsSync(downloadedArchivePath)).toBe(true);

  await enableExperimentalFeatures(page);
  await page.reload({ waitUntil: 'networkidle' });
  await openDataSupportSettings(page);
  await page.locator('#restore-archive-file').setInputFiles(downloadedArchivePath);
  await page.locator('#btn-restore-dry-run').click();
  await expect(page.locator('#protected-restore-panel')).toBeVisible();

  await page.route('**/api/backup/restore/jobs/*/apply', async route => {
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Protected restore was interrupted and requires recovery.', code: 'RESTORE_APPLY_INTERRUPTED' })
    });
  });
  await page.route('**/api/backup/restore/jobs/*', async (route, request) => {
    if (request.method() !== 'GET') return route.continue();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 'stub', status: 'interrupted', checkpoint_phase: 'baseline:json' })
    });
  });

  await page.locator('#btn-protected-restore-apply').click();
  await page.locator('#system-dialog-modal #system-dialog-confirm').click();
  await expect(page.locator('#btn-protected-restore-abort')).toBeVisible();
  await expect(page.locator('#protected-restore-recovery')).toContainText('Restoring the enclosure baseline');

  await page.unroute('**/api/backup/restore/jobs/*/apply');
  await page.route('**/api/backup/restore/jobs/*/abort', async route => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'stub', success: true, status: 'aborted' }) });
  });

  await page.locator('#btn-protected-restore-abort').click();
  const abortConfirm = page.locator('#system-dialog-modal');
  await expect(abortConfirm).toBeVisible();
  await expect(abortConfirm.locator('#system-dialog-confirm')).toHaveClass(/danger/);
  await expect(abortConfirm).toContainText(/roll ?back|roll back/i);
  await abortConfirm.locator('#system-dialog-confirm').click();

  await expect(page.locator('.toast').filter({ hasText: 'rolled back' })).toBeVisible();
  await expect(page.locator('#protected-restore-panel')).toBeHidden();
  await expect(page.locator('#btn-restore-apply')).toBeVisible();

  await page.unroute('**/api/backup/restore/jobs/*');
  await page.unroute('**/api/backup/restore/jobs/*/abort');
});
