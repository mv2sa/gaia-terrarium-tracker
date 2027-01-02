const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { expect, test, getSmokeNotesDir, spawnWorkerServer, stopWorkerServer, isPidAlive } = require('./smoke-server-fixture');
const { createSmokePage } = require('./trends-loading-helpers');
const { readZipEntryBuffer, listZipEntries } = require('../../lib/archive-helper');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');
const { createBackupArchiveToFile, snapshotBaselineFiles } = require('../../lib/backup-export');
const { ENCRYPTION_MODE } = require('../../lib/backup-encrypted-zip');
const { encodeRecoveryCandidate } = require('../../lib/backup-recovery-artifact');
const { run: initializeMarker } = require('../../scripts/initialize-source-install-marker');
const { createBlueWhaleC02aFixture } = require('../helpers/blue-whale-c02a-fixture');
const { launchServer, stopServer, unusedPort } = require('../helpers/gaia-http-process');
const Database = require('better-sqlite3');

function seed() {
  const notes = getSmokeNotesDir();
  // Reset only this fixture's notes, never the live server's data root: staging siblings belong to the
  // already-running real server and must survive between the viewport journeys.
  fs.mkdirSync(notes, { recursive: true });
  // This smoke journey exercises the experimental Backup & Restore surface;
  // opt in at fixture scope rather than changing the production default.
  fs.mkdirSync(path.join(notes, 'auth'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(notes, 'auth', 'experimental-features.json'), '{"features":{"keeper_ai":false,"blue_whale":true}}\n', { mode: 0o600 });
  for (const id of ['smoke-enclosure', 'unselected-zone', 'room-reference']) {
    const dir = path.join(notes, id);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  fs.mkdirSync(path.join(notes, 'smoke-enclosure', 'observations'), { recursive: true });
  const resident = { id: 'synthetic-resident', name: 'Fern', species: 'Synthetic species', gender: 'unknown_unsexed', gender_confirmed: false, active: true };
  const baseline = migrateLegacyOccupancy({ baseline: { resident, residents: [resident], primary_resident_id: resident.id, care_profiles: [], care_sheet: '', general_instructions: '', enclosure: {}, soil: {}, environment_targets: {}, schedules: {}, cleanup_crew: {}, plants: {} }, installationTimezone: 'Etc/UTC', migrationInstant: '2020-01-01T00:00:00.000Z' });
  fs.writeFileSync(path.join(notes, 'smoke-enclosure', 'enclosure_baseline.json'), JSON.stringify(baseline));
  fs.writeFileSync(path.join(notes, 'smoke-enclosure', 'config.json'), JSON.stringify({ temperatureUnit: 'c' }));
  const registry = { default_terrarium: 'smoke-enclosure', terrariums: [
    { id: 'smoke-enclosure', name: 'Fern enclosure', theme: 'tropical', has_camera: false, has_sensors: false, role: 'animal' },
    { id: 'unselected-zone', name: 'Unselected enclosure', theme: 'tropical', has_camera: false, has_sensors: false, role: 'animal' },
    { id: 'room-reference', name: 'Room Reference', theme: 'tropical', has_camera: false, has_sensors: false, role: 'reference' }
  ] };
  fs.writeFileSync(path.join(notes, 'terrariums.json'), JSON.stringify(registry));
  for (const id of ['unselected-zone', 'room-reference']) {
    fs.mkdirSync(path.join(notes, id), { recursive: true });
    fs.writeFileSync(path.join(notes, id, 'keeper-record.md'), `Synthetic ${id} sentinel`);
  }
  const core = path.join(notes, 'smoke-enclosure', 'keeper-record.md');
  fs.writeFileSync(core, 'Synthetic retained keeper note');
  fs.writeFileSync(path.join(notes, 'smoke-enclosure', 'observations', '2026-01-01-report.json'), JSON.stringify({ note: 'Synthetic omitted report sentinel' }));
  const observation = path.join(notes, 'smoke-enclosure', 'observations', '2026-01-01-observations.jsonl');
  const raw = Buffer.from('{"timestamp":"2026-01-01T12:00:00Z","resident_sighted":false}\r\n\r\n{unclassified synthetic row}\r\n');
  fs.writeFileSync(observation, raw);
  return { notes, core, observation, raw };
}

async function openFirstRunRestore(page) {
  const overlay = page.locator('#onboarding-overlay');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(overlay).toBeVisible();
  await expect(page.locator('#onboarding-restore-callout')).toBeVisible();
  await expect(overlay.locator('.btn.primary:visible')).toHaveCount(1);
  await expect(overlay.locator('.btn.primary:visible')).toHaveText('Next');
  await page.locator('#btn-open-onboarding-restore').click();
  await expect(page.locator('#onboarding-restore-mount')).toBeVisible();
  await expect(overlay.locator('.btn.primary:visible')).toHaveCount(1);
  await expect(overlay.locator('.btn.primary:visible')).toHaveText('Preview backup');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

async function checkFirstRunPickers(page) {
  const viewport = page.viewportSize();
  const rootSize = await page.evaluate(() => document.documentElement.style.fontSize);
  const choice = value => page.locator(`[name="ob-restore-material-source"][value="${value}"]`);
  try {
    await page.setViewportSize({ width: 320, height: 760 });
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await choice('recovery-file').check();
    const body = page.locator('#onboarding-overlay .onboarding-body');
    await expect(body.locator('input[type="file"]:visible')).toHaveCount(2);
    expect(await body.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    for (const picker of await body.locator('input[type="file"]:visible').all()) {
      expect(await picker.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
      expect(await picker.evaluate(el => parseFloat(getComputedStyle(el, '::file-selector-button').minHeight))).toBeGreaterThanOrEqual(44);
    }
  } finally {
    await page.evaluate(size => { document.documentElement.style.fontSize = size; }, rootSize);
    await page.setViewportSize(viewport);
    await choice('none').check();
  }
}

async function finishFirstRun(page) {
  await expect(page.locator('[aria-label="Restore completed"]')).toContainText('Restored');
  await page.locator('#ob-restore-open-dashboard').click();
  await expect(page.locator('#onboarding-overlay')).toBeHidden();
  await expect(page.locator('body')).toContainText('Fern enclosure');
}

function errorCapture(page) {
  const consoleErrors = [], pageErrors = [];
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  page.on('pageerror', error => pageErrors.push(error.message));
  return { consoleErrors, pageErrors };
}

function assertOnlyExpected400(errors) {
  expect(errors.every(message => /^Failed to load resource: the server responded with a status of 400\b/.test(message))).toBe(true);
  errors.length = 0;
}

test('no-auth first run refuses restore', async ({ smokeServer }, info) => {
  const fixture = seed();
  fs.writeFileSync(path.join(fixture.notes, 'terrariums.json'), JSON.stringify({ default_terrarium: null, terrariums: [] }));
  const { page, cleanup } = await createSmokePage(test, info, { viewport: { width: 390, height: 844 } });
  try {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#onboarding-overlay')).toBeVisible();
    await expect(page.locator('#onboarding-restore-callout')).toBeHidden();
  } finally { await cleanup(); }
});

async function setupOwner(page, baseURL, notes, password) {
  await page.goto(`${baseURL}/login`, { waitUntil: 'domcontentloaded' });
  await page.locator('#setupToken').fill(fs.readFileSync(path.join(notes, 'setup-token.txt'), 'utf8').trim());
  await page.locator('#username').fill('C17Owner');
  await page.locator('#email').fill('c17-owner@example.test');
  await page.locator('#password').fill(password);
  await page.locator('#confirmPassword').fill(password);
  await page.locator('#submit').click();
  await page.waitForURL(url => url.pathname === '/');
}

async function rejectCorruptArchive(page, consoleErrors) {
  await page.locator('#ob-restore-file').setInputFiles({ name: 'broken.zip', mimeType: 'application/zip', buffer: Buffer.from('not a zip') });
  await page.locator('#ob-restore-primary').click();
  await expect(page.locator('#ob-restore-error[data-kind="corrupted-archive"]')).toBeVisible();
  assertOnlyExpected400(consoleErrors);
  await page.locator('#ob-restore-cancel').click();
  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#ob-restore-file')).toBeEnabled();
}

async function previewEncryptedRecovery(page, consoleErrors, recovery, ownerPassword) {
  const missingResponse = page.waitForResponse(r => r.url().includes('/preview') && r.request().method() === 'POST');
  await page.locator('#ob-restore-primary').click();
  expect((await (await missingResponse).json()).code).toBe('BACKUP_KEY_INVALID_INPUT');
  await expect(page.locator('#ob-restore-error[data-kind="material-required"]')).toBeVisible();
  await expect(page.locator('#ob-restore-material')).toHaveClass(/restore-material-highlight/);
  assertOnlyExpected400(consoleErrors);
  await page.locator('[name="ob-restore-material-source"][value="passphrase"]').check();
  await page.locator('#onboarding-restore-passphrase').fill('wrong-passphrase-for-c17-test!');
  const wrongResponse = page.waitForResponse(r => r.url().includes('/preview') && r.request().method() === 'POST');
  await page.locator('#ob-restore-primary').click();
  expect((await (await wrongResponse).json()).code).toBe('RESTORE_AUTHENTICATION_FAILED');
  await expect(page.locator('#ob-restore-error[data-kind="wrong-key"]')).toContainText(/no backdoor/i);
  await expect(page.locator('#onboarding-restore-passphrase')).toHaveValue('');
  assertOnlyExpected400(consoleErrors);
  await page.locator('[name="ob-restore-material-source"][value="recovery-file"]').check();
  await page.locator('#ob-restore-recovery-file').setInputFiles({ name: 'backup-recovery-key.json', mimeType: 'application/json', buffer: recovery });
  await page.locator('#ob-restore-primary').click();
  await expect(page.locator('#ob-restore-owner-confirm')).toBeVisible();
  await expect(page.locator('#ob-restore-material')).toHaveAttribute('disabled', '');
  await page.locator('#ob-restore-owner-confirm button[type="button"]').focus();
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => {
    const active = document.activeElement;
    return document.querySelector('#onboarding-overlay').contains(active) &&
      !active.matches('#ob-restore-material input:disabled');
  })).toBe(true);
  await page.locator('#ob-restore-owner-password').fill(ownerPassword);
  await page.locator('#ob-restore-owner-confirm button[type="submit"]').click();
}

for (const encrypted of [false, true]) {
test(`${encrypted ? 'encrypted' : 'plain'} selective first-run restore with local Owner auth`, async ({ smokeServer }, info) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-c17-auth-'));
  const data = path.join(root, 'data');
  const names = ['notes', 'resident-profile-authority', 'demo-notes', 'timelapse',
    'sensor-authority', 'evergreen-installation-state', 'media-quality-cache', 'backup-export-staging',
    'backup-restore-staging', 'upload-staging', 'tmp'];
  let server, browser;
  try {
    fs.mkdirSync(data, { mode: 0o700 });
    for (const name of names) fs.mkdirSync(path.join(data, name), { mode: 0o700 });
    const nativeEnv = Object.fromEntries(Object.entries({
      NOTES_DIR: 'notes', RESIDENT_PROFILE_AUTHORITY_DIR: 'resident-profile-authority', DEMO_NOTES_DIR: 'demo-notes',
      TIMELAPSE_DIR: 'timelapse', SENSOR_AUTHORITY_DIR: 'sensor-authority', EVERGREEN_INSTALLATION_STATE_DIR: 'evergreen-installation-state',
      MEDIA_QUALITY_CACHE_DIR: 'media-quality-cache', BACKUP_EXPORT_STAGING_DIR: 'backup-export-staging',
      BACKUP_RESTORE_STAGING_DIR: 'backup-restore-staging', UPLOAD_STAGING_DIR: 'upload-staging', TMPDIR: 'tmp'
    }).map(([key, name]) => [key, path.join(data, name)]));
    initializeMarker({ argv: ['--native', '--apply'], environment: nativeEnv });
    const source = path.join(root, 'source');
    fs.mkdirSync(path.join(source, 'fern', 'observations'), { recursive: true, mode: 0o700 });
    const registry = { default_terrarium: 'fern', terrariums: [
      { id: 'fern', name: 'Fern enclosure', theme: 'tropical', role: 'animal', has_camera: false, has_sensors: false }
    ] };
    fs.writeFileSync(path.join(source, 'terrariums.json'), JSON.stringify(registry));
    const baseline = { schema_version: 2, terrarium_id: 'fern', bioactive: false, plants: [], equipment: [],
      installation_timezone: 'Etc/UTC', provenance: { source: 'seed' }, residents: [], primary_resident_id: null, periods: [] };
    baseline.context_epoch = require('../../lib/occupancy-authority').contextEpoch(baseline);
    fs.writeFileSync(path.join(source, 'fern', 'enclosure_baseline.json'), JSON.stringify(baseline));
    fs.writeFileSync(path.join(source, 'fern', 'observations', '2026-01-01-observations.jsonl'),
      '{"timestamp":"2026-01-01T12:00:00Z","type":"caretaker_note","note":"Synthetic confirmed note","resident_sighted":true,"resident_confirmed":true}\n');
    const material = crypto.randomBytes(32).toString('base64url');
    const identity = { modelId: '00000000-0000-4000-8000-000000070001', purpose: 'portable-backup',
      keyId: '00000000-0000-4000-8000-000000000701', fingerprint: crypto.createHash('sha256').update(material).digest('hex'),
      keyGeneration: 1, exportId: '00000000-0000-4000-8000-000000001701', exportGeneration: 1, descriptorVersion: 1 };
    const recovery = encodeRecoveryCandidate(identity, material);
    const dest = path.join(root, 'archive.zip');
    await createBackupArchiveToFile({ notesDir: source, registry, tmpPath: `${dest}.tmp`, destPath: dest,
      scratchDir: path.join(root, 'scratch'), selection: { format_version: 2, terrariums: ['fern'], categories: ['core', 'observations'] },
      ...(encrypted ? { encryption: { mode: ENCRYPTION_MODE, passphrase: material } } : {}), ports: { snapshotBaselineFiles } });
    server = await spawnWorkerServer({ notesDir: nativeEnv.NOTES_DIR, timelapseDir: nativeEnv.TIMELAPSE_DIR, workspaceDir: root,
      env: { ...nativeEnv, LOCAL_AUTH_ENABLED: '1', BACKUP_KEY_MANAGEMENT_ENABLED: undefined, BIND_HOST: '127.0.0.1' } });
    expect(fs.existsSync(path.join(nativeEnv.NOTES_DIR, 'auth', 'experimental-features.json'))).toBe(false);
    const setup = await createSmokePage(test, info, { viewport: encrypted ? { width: 1280, height: 900 } : { width: 390, height: 844 }, reducedMotion: 'reduce' });
    browser = setup;
    const { page } = setup;
    const { consoleErrors, pageErrors } = errorCapture(page);
    const ownerPassword = 'synthetic-c17-owner-password!';
    const confirmations = [], uploads = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/backup/restore/jobs' && request.method() === 'POST') uploads.push(request);
    });
    page.on('response', response => {
      if (new URL(response.url()).pathname === '/api/backup/keys/confirm') confirmations.push(response.status());
    });
    await setupOwner(page, server.baseURL, nativeEnv.NOTES_DIR, ownerPassword);
    await openFirstRunRestore(page);
    await checkFirstRunPickers(page);
    if (!encrypted) await rejectCorruptArchive(page, consoleErrors);
    await page.locator('#ob-restore-file').setInputFiles(dest);
    if (encrypted) {
      await previewEncryptedRecovery(page, consoleErrors, recovery, ownerPassword);
    } else {
      await page.locator('#ob-restore-primary').click();
    }
    const preview = page.locator('[aria-label="Backup preview summary"]');
    await expect(preview).toContainText('Fern enclosure');
    await preview.locator('summary').click();
    await expect(preview).toContainText('Checksum verification: passed');
    // The recovery file is cleared after preview and must be supplied again for apply.
    if (encrypted) {
      await page.locator('[name="ob-restore-material-source"][value="recovery-file"]').check();
      await page.locator('#ob-restore-recovery-file').setInputFiles({ name: 'backup-recovery-key.json', mimeType: 'application/json', buffer: recovery });
    }
    await page.locator('#ob-restore-primary').click();
    await expect(page.locator('#system-dialog-modal')).toContainText(/Archive SHA-256: [a-f0-9]{64}/);
    await page.locator('#system-dialog-confirm').click();
    if (encrypted) {
      await expect(page.locator('#ob-restore-owner-confirm')).toBeVisible();
      await page.locator('#ob-restore-owner-password').fill(ownerPassword);
      await page.locator('#ob-restore-owner-confirm button[type="submit"]').click();
    } else {
      await expect(page.locator('#ob-restore-jump-latest')).toHaveText('View latest restored data (2026-01-01)');
    }
    await finishFirstRun(page);
    expect(confirmations).toEqual(encrypted ? [200, 200] : []);
    expect(uploads).toHaveLength(encrypted ? 1 : 2);
    const storage = await page.evaluate(() => JSON.stringify(localStorage));
    for (const secret of [material, recovery.toString(), ownerPassword, 'wrong-passphrase-for-c17-test!']) expect(storage).not.toContain(secret);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    try {
      if (browser) await browser.cleanup();
    } finally {
      if (server) await stopWorkerServer(server.child, root, server.serverPid);
      else fs.rmSync(root, { recursive: true, force: true });
    }
    expect(isPidAlive(server?.child.pid)).toBe(false);
    expect(isPidAlive(server?.serverPid)).toBe(false);
    expect(fs.existsSync(root)).toBe(false);
  }
});
}

for (const [name, width, height] of [['desktop', 1280, 900], ['390', 390, 844], ['320', 320, 760]]) {
  test(`real selective export, staged preview and confirmed restore at ${name}`, async ({ smokeServer }, info) => {
    const fixture = seed();
    const { page, consoleErrors, cleanup } = await createSmokePage(test, info, { viewport: { width, height }, reducedMotion: 'reduce' });
    const backupCalls = [];
    let serverLog = '';
    const recordLog = chunk => { serverLog = (serverLog + chunk).slice(-16000); };
    smokeServer.child.stdout.on('data', recordLog); smokeServer.child.stderr.on('data', recordLog);
    page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/backup/')) backupCalls.push(request); });
    try {
      await page.goto('/?tab=tab-settings&settings=data-support&section=data-protection-section', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      const root = page.locator('#backup-selective');
      await expect(page.locator('[data-backup-terrarium]')).toHaveCount(3);
      await expect(page.locator('#backup-category-core')).toBeChecked();
      await expect(page.locator('#backup-category-core')).toBeDisabled();
      await expect(page.locator('#backup-category-sensor_authority')).toBeDisabled();
      await expect(root).toContainText('Unavailable in this version');
      await expect(root.locator('.backup-choice').getByRole('switch')).toHaveCount(9);
      const core = root.getByRole('switch', { name: 'Enclosure records', exact: true });
      await expect(core).toHaveAccessibleDescription(/Required.*resident reference photos, even if uploads are off/);
      await expect(root.getByRole('switch', { name: 'Canonical sensor history' })).not.toBeChecked();
      await expect(root.getByRole('switch', { name: 'Room Reference' })).toHaveAccessibleDescription('Ambient records');
      await expect(root.locator('#backup-encryption-choice').getByRole('radio')).toHaveCount(2);
      await expect(root.locator('.backup-selection-heading .experimental-badge')).toHaveText('Experimental');
      for (const name of ['Create & download', 'Prepare to copy']) {
        await expect(root.getByRole('button', { name, exact: true })).toHaveAccessibleDescription(/^Experimental /);
      }
      const uploads = root.getByRole('switch', { name: 'Uploaded photos' });
      await uploads.locator('xpath=ancestor::label').locator('small').click();
      await expect(uploads).not.toBeChecked();
      await uploads.press('Space');
      await expect(uploads).toBeChecked();
      await expect(uploads).toBeFocused();
      expect(backupCalls.filter(r => r.method() !== 'GET')).toEqual([]);
      const unselected = page.locator('[data-backup-terrarium="unselected-zone"]');
      await unselected.focus(); await unselected.press('Space'); await expect(unselected).not.toBeChecked();
      await page.locator('[data-backup-terrarium="room-reference"]').uncheck();
      await page.locator('[data-backup-terrarium="smoke-enclosure"]').uncheck();
      await expect(page.locator('#btn-download-backup')).toBeDisabled();
      await expect(page.locator('#backup-selection-summary')).toContainText('Select at least one');
      await page.locator('[data-backup-terrarium="smoke-enclosure"]').check();
      await page.locator('#backup-category-reports').uncheck();
      await expect(page.locator('#backup-selection-summary')).toContainText('Historical reports');
      await root.scrollIntoViewIfNeeded(); await page.mouse.move(0, 0);
      await page.screenshot({ path: info.outputPath(`backup-selective-selection-${name}.png`), animations: 'disabled', fullPage: true });
      expect(await root.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const [download] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.locator('#btn-download-backup').click()]);
      const zip = fs.readFileSync(await download.path());
      const manifest = JSON.parse((await readZipEntryBuffer(zip, 'backup-manifest.json')).toString());
      expect(manifest.version).toBe(2); expect(manifest.archive_scope).toBe('selective');
      expect(manifest.selection.terrariums).toEqual(['smoke-enclosure']);
      expect(manifest.selection.categories).not.toContain('reports'); expect(manifest.selection.categories).toContain('core');
      const entries = await listZipEntries(zip);
      expect(entries.some(entry => entry.name.includes('unselected-zone'))).toBe(false);
      expect(entries.some(entry => entry.name.includes('room-reference'))).toBe(false);
      expect(entries.some(entry => entry.name.endsWith('2026-01-01-report.json'))).toBe(false);
      expect((await readZipEntryBuffer(zip, 'notes/smoke-enclosure/keeper-record.md')).toString()).toBe('Synthetic retained keeper note');
      expect(fs.readFileSync(fixture.observation)).toEqual(fixture.raw);
      const body = backupCalls.find(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/backup/export/jobs').postDataJSON();
      expect(body.format_version).toBe(2); expect(body.terrariums).toEqual(['smoke-enclosure']);
      expect([...manifest.selection.categories].sort()).toEqual([...body.categories].sort());
      expect(backupCalls.filter(r => r.method() === 'POST' && new URL(r.url()).pathname === '/api/backup/export/jobs')).toHaveLength(1);
      await expect(page.locator('#backup-export-progress')).toContainText('Download started');
      await expect(page.locator('#backup-export-progress')).toContainText('Canonical sensor history: unavailable');
      const unclassified = manifest.files.reduce((total, file) => total + ['oversize', 'invalid_utf8', 'unparseable'].reduce((sum, key) => sum + (file.candidate_filter?.unclassified?.[key] || 0), 0), 0);
      expect(unclassified).toBeGreaterThan(0);
      const keptWarning = `${unclassified} rows could not be classified and were kept as-is; they may include pending candidates.`;
      await expect(page.locator('#backup-export-progress')).toContainText(keptWarning);
      fs.writeFileSync(fixture.core, 'Synthetic local change before restore');
      await page.locator('#restore-archive-file').setInputFiles({ name: 'synthetic-selective.zip', mimeType: 'application/zip', buffer: zip });
      await page.locator('#btn-restore-dry-run').click();
      await expect(page.locator('#restore-preview-output')).toContainText('Selective backup · format 2');
      await expect(page.locator('#restore-preview-output')).toContainText('Checksum verification: passed');
      await expect(page.locator('#restore-preview-output')).toContainText('Historical reports: excluded');
      await expect(page.locator('#restore-preview-output')).toContainText('no whole-restore rollback');
      await expect(page.locator('#restore-preview-output')).toContainText(keptWarning);
      expect(backupCalls.filter(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/backup/restore/jobs')).toHaveLength(1);
      await page.locator('#restore-mode').selectOption('overwrite');
      await page.locator('#btn-restore-apply').click();
      await expect(page.locator('#system-dialog-modal')).toBeVisible();
      await page.locator('#system-dialog-cancel').click();
      expect(backupCalls.some(request => new URL(request.url()).pathname.endsWith('/apply'))).toBe(false);
      const restoreApplied = page.waitForResponse(response => response.request().method() === 'POST' &&
        /^\/api\/backup\/restore\/jobs\/[^/]+\/apply$/.test(new URL(response.url()).pathname));
      await page.locator('#btn-restore-apply').click(); await page.locator('#system-dialog-confirm').click();
      const applyResponse = await restoreApplied;
      expect(applyResponse.ok()).toBe(true);
      await applyResponse.finished();
      await expect(page.locator('#restore-preview-output')).toContainText('Restore applied:');
      expect(fs.readFileSync(fixture.core, 'utf8')).toBe('Synthetic retained keeper note');
      expect(fs.readFileSync(path.join(fixture.notes, 'unselected-zone', 'keeper-record.md'), 'utf8')).toBe('Synthetic unselected-zone sentinel');
      const applied = backupCalls.find(request => new URL(request.url()).pathname.endsWith('/apply')).postDataJSON();
      expect(applied.mode).toBe('overwrite'); expect(applied.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(backupCalls.filter(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/backup/restore/jobs')).toHaveLength(1);
      await page.screenshot({ path: info.outputPath(`backup-selective-restored-${name}.png`), animations: 'disabled', fullPage: true });
      expect(consoleErrors).toEqual([]);
    } catch (error) {
      await info.attach('synthetic-server-log', { body: serverLog, contentType: 'text/plain' });
      throw error;
    } finally {
      smokeServer.child.stdout.off('data', recordLog); smokeServer.child.stderr.off('data', recordLog);
      await cleanup();
    }
  });
}

for (const [name, width, height] of [['desktop', 1280, 900], ['390', 390, 844]]) {
  test(`raw camera offline merge review at ${name}`, async ({ smokeServer }, info) => {
    seed();
    const { page, consoleErrors, cleanup } = await createSmokePage(test, info, { viewport: { width, height }, reducedMotion: 'reduce' });
    const plan = 'a'.repeat(64);
    const ready = {
      ok: true, dry_run: true, hashes_verified: true, run_id: '1'.repeat(32), restore_id: '2'.repeat(32),
      manifest_sha256: 'b'.repeat(64), plan_sha256: plan, can_apply: true, journal_status: null,
      journal_plan_sha256: null, conflicts: [],
      summary: { total_staged_files: 3, total_staged_bytes: 30, exact_match_count: 2, exact_match_bytes: 20,
        identical_mtime_differs_count: 1, to_add_count: 1, to_add_bytes: 10, conflict_count: 0, conflict_bytes: 0 }
    };
    const blocked = { ...ready, can_apply: false,
      summary: { total_staged_files: 2, total_staged_bytes: 20, exact_match_count: 0, exact_match_bytes: 0,
        identical_mtime_differs_count: 0, to_add_count: 0, to_add_bytes: 0, conflict_count: 2, conflict_bytes: 20 },
      conflicts: ['size_mismatch', 'parent_type_mismatch'].map((reason, i) => ({
        path: `2024/frame${i}.jpg`, reason, staged_size: 10, staged_sha256: plan,
        target_size: i === 0 ? 8 : null, target_sha256: null,
        ...(i === 1 ? { blocked_ancestor: '2024' } : {})
      })) };
    try {
      await page.goto('/?tab=tab-settings&settings=data-support&section=data-protection-section', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      const root = page.locator('#backup-media-merge');
      await expect(root).toBeVisible();
      await root.locator('.c14-paste-disclosure summary').click();
      await root.locator('#c14-merge-json').fill(JSON.stringify(blocked));
      await root.locator('#btn-c14-merge-review').click();
      await expect(root.locator('.c14-merge-banner')).toContainText('Blocked by conflicts');
      await expect(root.locator('.c14-reason-card')).toHaveCount(2);
      await expect(root.locator('.c14-conflict-item')).toHaveCount(2);
      await expect(root.locator('.c14-conflict-list')).toContainText('2024/frame1.jpg');
      await expect(root.locator('.c14-cli-command')).toHaveCount(0);
      await root.locator('#btn-c14-merge-clear').click();
      await root.locator('#c14-merge-json').fill(JSON.stringify(ready));
      await root.locator('#btn-c14-merge-review').click();
      await expect(root.locator('.c14-merge-banner')).toContainText('Ready to apply');
      await expect(root.locator('.c14-summary-card')).toHaveCount(4);
      await expect(root.locator('.c14-plan-details')).toContainText(plan);
      await expect(root.locator('.c14-cli-command')).toHaveText(`python3 -m raw_camera_backup merge-apply --scratch <SCRATCH_DIR> --target <TARGET_TIMELAPSE_DIR> --confirm-plan ${plan}`);
      await expect(root.locator('.c14-handoff-notice')).toContainText(/non-destructive.*UID.*permissions/s);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(consoleErrors).toEqual([]);
    } finally { await cleanup(); }
  });
}

async function createRestoredBrowserFixture() {
  const source = await createBlueWhaleC02aFixture();
  try {
    const mkdir = directory => { fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); return directory; };
    const root = mkdir(path.join(source.root, 'installation'));
    const paths = Object.fromEntries(Object.entries({ notesDir: 'notes', profileDir: 'resident-profile-authority',
      timelapseDir: 'timelapse', authorityDir: 'sensor-authority', installationStateDir: 'evergreen-installation-state'
    }).map(([key, name]) => [key, mkdir(path.join(root, name))]));
    const historyRoot = mkdir(path.join(root, 'sensor-history'));
    mkdir(path.join(paths.notesDir, 'auth'));
    const cutoff = new Date().toISOString(), jobId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', recoveryId = 'c'.repeat(32);
    const baseline = { schema_version: 2, terrarium_id: 'terra', bioactive: false, plants: [], equipment: [],
      installation_timezone: 'Etc/UTC', provenance: { source: 'seed' }, residents: [], primary_resident_id: null, periods: [] };
    baseline.context_epoch = require('../../lib/occupancy-authority').contextEpoch(baseline);
    fs.writeFileSync(path.join(source.notesDir, 'terra', 'enclosure_baseline.json'), JSON.stringify(baseline), { mode: 0o600 });
    mkdir(path.join(source.notesDir, 'terra', 'observations'));
    fs.writeFileSync(path.join(source.notesDir, 'terra', 'observations', '2026-01-01-observations.jsonl'),
      '{"timestamp":"2026-01-01T12:00:00Z","type":"caretaker_note","note":"Synthetic historical note"}\n', { mode: 0o600 });
    fs.cpSync(source.notesDir, paths.notesDir, { recursive: true });
    const dest = path.join(source.root, 'handover.zip');
    const exported = await require('../../lib/backup-selective-export').createSelectiveBackupArchiveToFile({
      notesDir: source.notesDir, registry: source.registry, generatedAt: cutoff,
      selection: { format_version: 2, categories: ['core', 'observations', 'sensor_authority'], terrariums: source.registry.terrariums.map(item => item.id) },
      tmpPath: `${dest}.tmp`, destPath: dest, scratchDir: path.join(source.root, 'handover-scratch'),
      ports: { sensorAuthorityArchiveEnabled: true, snapshotLogicalAuthorityForExport: source.snapshotProvider, Database, fs, snapshotBaselineFiles: async files => files }
    });
    const zip = fs.readFileSync(dest), hash = value => crypto.createHash('sha256').update(value).digest('hex');
    const archiveSha256 = hash(zip), manifest = exported.manifest;
    await require('../../lib/sensor-authority-dla').restoreDla({ manifest, readChunk: entry => readZipEntryBuffer(zip, entry),
      recoveryRoot: historyRoot, recoveryId, archiveSha256, jobId, fs, Database,
      protectedRoots: { authorityDir: paths.authorityDir, liveDir: paths.authorityDir, notesDir: paths.notesDir,
        authDir: path.join(paths.notesDir, 'auth'), mediaDir: paths.timelapseDir } });
    paths.historyDbPath = path.join(historyRoot, recoveryId, 'dla.sqlite');
    const authorityBytes = await readZipEntryBuffer(zip, 'sensor-authority/manifest.json');
    const manifestBytes = await readZipEntryBuffer(zip, 'backup-manifest.json');
    const { WIRE_FORMAT, AUTHORITY_FORMAT } = require('../../lib/keeper-continuity-schema');
    const continuity = Buffer.from(JSON.stringify({ format: WIRE_FORMAT, version: 2, archive_scope: 'keeper_continuity', generated_at: cutoff, events: [] }));
    mkdir(path.join(paths.notesDir, 'keeper-continuity'));
    fs.writeFileSync(path.join(paths.notesDir, 'keeper-continuity', 'events.json'), JSON.stringify({ format: AUTHORITY_FORMAT, version: 1, events: [] }), { mode: 0o600 });
    const evidence = mkdir(path.join(paths.installationStateDir, 'recovery-evidence'));
    for (const [name, bytes] of [['backup-manifest.json', manifestBytes], ['sensor-authority-manifest.json', authorityBytes], ['keeper-continuity-events.json', continuity]]) {
      fs.writeFileSync(path.join(evidence, name), bytes, { mode: 0o600 });
    }
    require('../../lib/app-data-format-marker-core').initializeRestoreMarker({ stateDir: paths.installationStateDir,
      restoreOperationId: jobId, pointBinding: archiveSha256, restoreInstant: cutoff });
    const rootIdentity = Object.fromEntries(Object.entries({ notes: paths.notesDir, profile: paths.profileDir, timelapse: paths.timelapseDir,
      authority: paths.authorityDir, installationState: paths.installationStateDir }).map(([key, dir]) => {
      const stat = fs.statSync(dir, { bigint: true }); return [key, { dev: String(stat.dev), ino: String(stat.ino) }];
    }));
    const point = require('../../lib/backup-recovery/descriptor').createPointIndex({ pointId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      sourceCutoff: cutoff, nativeIds: { app: 'a'.repeat(64), media: 'b'.repeat(64) }, manifestSha256: hash(manifestBytes) });
    const categories = require('../../lib/backup-recovery/completed-job').REQUIRED_CATEGORIES;
    const dlaRoot = manifest.sensor_authority.dla_root;
    const job = { id: jobId, sha256: archiveSha256, status: 'applied', recoveryId, dlaPublished: true,
      dlaCheckpoint: { phase: 'published', recoveryId, dlaRoot }, sensorAuthorityResult: { recovery_id: recoveryId, dla_root: dlaRoot },
      sensorAuthorityManifestSha256: hash(authorityBytes), continuityEvidenceSha256: hash(continuity),
      continuityPlan: { archive_scope: 'keeper_continuity', archive_sha256: hash(continuity), event_count: 0 },
      categoryCheckpoints: Object.fromEntries(categories.map(category => [category, { phase: 'complete' }])),
      manualRecovery: { point, paths, completedCategories: [...categories], rootIdentity, historySha256: hash(fs.readFileSync(paths.historyDbPath)) } };
    const store = mkdir(path.join(source.root, 'jobs'));
    const { restoreJobPaths, writeRestoreJobRecord } = require('../../lib/restore-jobs');
    const jobPath = restoreJobPaths(store, jobId).recordPath;
    writeRestoreJobRecord(jobPath, job);
    return { source, paths, jobPath };
  } catch (error) { await source.cleanup(); throw error; }
}

test('restored-mode reports use the real read-only historical report', async ({ smokeServer }, info) => {
  test.setTimeout(90000);
  let fixture, child, browser, releaseLatest;
  try {
    fixture = await createRestoredBrowserFixture();
    const { source, paths, jobPath } = fixture;
    const port = await unusedPort();
    const env = { PATH: process.env.PATH, HOME: source.root, TMPDIR: source.root, TZ: 'Etc/UTC',
      PORT: String(port), BIND_HOST: '127.0.0.1', NOTES_DIR: paths.notesDir, RESIDENT_PROFILE_AUTHORITY_DIR: paths.profileDir,
      TIMELAPSE_DIR: paths.timelapseDir, SENSOR_AUTHORITY_DIR: paths.authorityDir, EVERGREEN_INSTALLATION_STATE_DIR: paths.installationStateDir,
      GAIA_RESTORED_JOB: jobPath, GAIA_RESTORED_HISTORY_DB: paths.historyDbPath, LOCAL_AUTH_ENABLED: '1',
      SENSOR_HISTORY_SOURCE: 'server', UPLOAD_STAGING_DIR: path.join(source.root, 'uploads') };
    ({ child } = await launchServer(env));
    browser = await createSmokePage(test, info, { viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const { page, consoleErrors } = browser, requests = [];
    const setupToken = fs.readFileSync(path.join(paths.notesDir, 'setup-token.txt'), 'utf8').trim();
    const setupRes = await page.request.post(`http://127.0.0.1:${port}/api/auth/setup`, {
      data: { setupToken, username: 'RestoredOwner', email: 'restored-owner@example.test',
        password: 'synthetic-c17-owner-password!', confirmPassword: 'synthetic-c17-owner-password!' }
    });
    expect(setupRes.ok()).toBe(true);
    const gate = new Promise(resolve => { releaseLatest = resolve; });
    let latestReached;
    const latestPending = new Promise(resolve => { latestReached = resolve; });
    await page.route('**/api/reports**', async route => {
      const request = route.request(), pathname = new URL(request.url()).pathname;
      requests.push({ path: pathname, method: request.method() });
      if (pathname === '/api/reports/latest' && request.method() === 'GET') { latestReached(); await gate; }
      await route.continue();
    });
    await page.route('**/api/auth/status**', route => route.abort(), { times: 1 });
    await page.goto(`http://127.0.0.1:${port}/?tab=tab-reports`, { waitUntil: 'domcontentloaded' });
    await latestPending;
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    const generate = page.locator('#btn-generate-report');
    await expect(generate).toBeDisabled();
    const latestResponse = page.waitForResponse(r => new URL(r.url()).pathname === '/api/reports/latest');
    releaseLatest(); releaseLatest = null;
    expect((await latestResponse).headers()['x-gaia-restored-mode']).toBe('read-only');
    await expect(generate).toHaveText('View historical report');
    await expect(generate).toBeEnabled();
    await expect(page.locator('#btn-reload-report')).toBeDisabled();
    const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/reports' && r.request().method() === 'GET');
    await generate.click();
    const reportResponse = await response;
    expect(reportResponse.status(), await reportResponse.text()).toBe(200);
    await expect(page.locator('body')).toContainText('Read-only historical report · not saved.');
    await expect(page.locator('#btn-download-report')).toBeEnabled();
    await expect(page.locator('#reports-snapshot-status')).toBeHidden();
    expect(requests.filter(r => r.path === '/api/reports' && r.method === 'POST')).toEqual([]);
    expect(consoleErrors.filter(message => !/^Failed to load resource: net::ERR_FAILED$/.test(message))).toEqual([]);
  } finally {
    if (releaseLatest) releaseLatest();
    try { if (browser) await browser.cleanup(); }
    finally { try { if (child) await stopServer(child); } finally { if (fixture) await fixture.source.cleanup(); } }
  }
});

for (const [name, width, height] of [['desktop', 1280, 900], ['390', 390, 844], ['320', 320, 760]]) {
  test(`synthetic completion warning, reload and same-job Finish restore at ${name}`, async ({ smokeServer }, info) => {
    seed();
    const { page, consoleErrors, cleanup } = await createSmokePage(test, info, { viewport: { width, height }, reducedMotion: 'reduce' });
    const hash = 'a'.repeat(64), id = 'synthetic-completion-recovery';
    const preview = { archive_scope: 'selective', checksum_verified: true, files: [{ path: 'notes/smoke-enclosure/keeper-record.md', action: 'write' }],
      terrariums: [{ id: 'smoke-enclosure', name: 'Fern enclosure', action: 'merge' }], selection: { terrariums: ['smoke-enclosure'], categories: ['core'] }, categories: [{ id: 'core', status: 'included' }] };
    const calls = [];
    let status = 'uploaded', applyCount = 0;
    // Presentation-response simulation only. Backend ENOSPC/journal/lock semantics
    // are covered by real route tests; no live restore or private records are used.
    await page.route('**/api/backup/restore/jobs**', async route => {
      const request = route.request(), pathname = new URL(request.url()).pathname;
      calls.push({ path: pathname, method: request.method(), body: pathname.endsWith('/apply') ? request.postDataJSON() : null });
      const job = { id, sha256: hash, status, ...(status === 'applied' ? { completion_pending: true, mode: 'overwrite' } : {}) };
      if (pathname === '/api/backup/restore/jobs') return route.fulfill({ json: job });
      if (pathname.endsWith('/preview')) {
        if (status !== 'applied') status = 'previewed';
        return route.fulfill({ json: { ...job, status, preview } });
      }
      if (pathname.endsWith('/apply')) {
        applyCount++; status = 'applied';
        return route.fulfill({ json: { success: true, job_id: id, mode: 'overwrite', files_written: ['notes/smoke-enclosure/keeper-record.md'], preview,
          ...(applyCount < 3 ? { persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED', message: 'ENOSPC /private/synthetic-host-path' } } : {}) } });
      }
      return route.fulfill({ json: job });
    });
    try {
      console.log(`Synthetic restore-completion presentation journey ${name}: ${smokeServer.baseURL}`);
      await page.goto('/?tab=tab-settings&settings=data-support&section=data-protection-section', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      await expect(page.locator('[data-backup-terrarium]')).toHaveCount(3);
      await page.locator('#restore-archive-file').setInputFiles({ name: 'synthetic.zip', mimeType: 'application/zip', buffer: Buffer.from('synthetic response fixture') });
      await page.locator('#btn-restore-dry-run').click();
      await expect(page.locator('#restore-preview-output')).toContainText('Checksum verification: passed');
      expect(calls.filter(call => call.path.endsWith('/preview'))).toEqual([
        { path: `/api/backup/restore/jobs/${id}/preview`, method: 'POST', body: null }
      ]);
      await page.locator('#restore-mode').selectOption('overwrite');
      await page.locator('#btn-restore-apply').click(); await page.locator('#system-dialog-confirm').click();
      const output = page.locator('#restore-preview-output'), finish = page.getByRole('button', { name: 'Finish restore', exact: true });
      await expect(output).toContainText('Restore files are applied, but completion is not recorded. Care entries remain paused. Finish this same restore to record completion.');
      await expect(finish).toBeEnabled(); await expect(page.locator('#restore-mode')).toBeDisabled();
      await expect(page.locator('#restore-archive-file')).toBeDisabled(); await expect(page.locator('#btn-staged-restore-cancel')).toBeHidden();
      await expect(page.locator('#btn-download-backup')).toBeDisabled(); await expect(page.locator('body')).not.toContainText('/private/');
      await page.getByRole('button', { name: 'Refresh restore status' }).click();
      await expect(finish).toBeEnabled(); await expect(output).toContainText('Care entries remain paused');
      const section = page.locator('#data-protection-section');
      expect(await section.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.reload({ waitUntil: 'domcontentloaded' }); await expect(page.locator('#app-loading-splash')).toBeHidden();
      await expect(finish).toBeEnabled(); await expect(page.locator('#restore-mode')).toHaveValue('overwrite');
      expect(await page.locator('#restore-archive-file').evaluate(node => node.files.length)).toBe(0);
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('terrarium_selective_restore_job_v2')))).toEqual({ id, sha256: hash, mode: 'overwrite', completion_pending: true });
      // A known top scroll prevents the sticky header from bisecting a tall
      // element capture. Reload also removes the earlier preview-ready toast.
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: info.outputPath(`backup-completion-pending-${name}.png`), animations: 'disabled', fullPage: true });
      // Files are already applied. Finish retries only terminal-record persistence,
      // not archive preview/decryption or another dataset apply (selective backup contract).
      expect(calls.filter(call => call.path.endsWith('/preview'))).toHaveLength(1);
      const firstFinishStart = calls.length;
      await finish.focus(); await finish.press('Enter');
      await expect(page.getByRole('dialog', { name: 'Finish this restore?' })).toBeVisible();
      await expect(page.locator('#system-dialog-modal')).toContainText(`Archive confirmation: ${hash}`);
      await expect(page.locator('#system-dialog-modal')).toContainText('original overwrite mode');
      await page.locator('#system-dialog-confirm').click(); await expect(output).toContainText('Care entries remain paused');
      await expect(finish).toBeEnabled();
      expect(calls.slice(firstFinishStart).filter(call => call.path.endsWith('/preview'))).toHaveLength(0);
      expect(calls.slice(firstFinishStart).filter(call => call.path.endsWith('/apply'))).toEqual([
        { path: `/api/backup/restore/jobs/${id}/apply`, method: 'POST', body: { sha256: hash, mode: 'overwrite', completion_only: true } }
      ]);
      const secondFinishStart = calls.length;
      await finish.click(); await page.locator('#system-dialog-confirm').click();
      await expect(output).toContainText('Restore completion recorded: 1 file(s) written.'); await expect(page.locator('#btn-restore-apply')).toBeDisabled();
      expect(calls.slice(secondFinishStart).filter(call => call.path.endsWith('/preview'))).toHaveLength(0);
      expect(calls.slice(secondFinishStart).filter(call => call.path.endsWith('/apply'))).toEqual([
        { path: `/api/backup/restore/jobs/${id}/apply`, method: 'POST', body: { sha256: hash, mode: 'overwrite', completion_only: true } }
      ]);
      expect(await page.evaluate(() => localStorage.getItem('terrarium_selective_restore_job_v2'))).toBeNull();
      expect(calls.filter(call => call.path === '/api/backup/restore/jobs')).toHaveLength(1);
      const applied = calls.filter(call => call.path.endsWith('/apply'));
      expect(applied).toHaveLength(3);
      for (const [index, call] of applied.entries()) expect(call).toEqual({ path: `/api/backup/restore/jobs/${id}/apply`, method: 'POST', body: { sha256: hash, mode: 'overwrite', ...(index ? { completion_only: true } : {}) } });
      expect(calls.filter(call => call.path.endsWith('/preview'))).toHaveLength(1);
      expect(calls.filter(call => call.path.endsWith('/abort'))).toHaveLength(0);
      expect(consoleErrors).toEqual([]);
    } finally { await cleanup(); }
  });
}

test('real server backup health and storage dashboard renders live storage, pools, and explicit C13 camera status', async ({ page: _unused }, info) => {
  const tmpRoot = fs.mkdtempSync(path.join('/tmp', 'bw-c11-smoke-'));
  fs.chmodSync(tmpRoot, 0o700);
  let server = null;
  let browser = null;
  try {
    const data = path.join(tmpRoot, 'data');
    fs.mkdirSync(data, { mode: 0o700 });
    const nativeEnv = Object.fromEntries(Object.entries({
      NOTES_DIR: 'notes', RESIDENT_PROFILE_AUTHORITY_DIR: 'resident-profile-authority', DEMO_NOTES_DIR: 'demo-notes',
      TIMELAPSE_DIR: 'timelapse', SENSOR_AUTHORITY_DIR: 'sensor-authority', EVERGREEN_INSTALLATION_STATE_DIR: 'evergreen-installation-state',
      MEDIA_QUALITY_CACHE_DIR: 'media-quality-cache', BACKUP_EXPORT_STAGING_DIR: 'backup-export-staging',
      BACKUP_RESTORE_STAGING_DIR: 'backup-restore-staging', UPLOAD_STAGING_DIR: 'upload-staging', TMPDIR: 'tmp'
    }).map(([key, name]) => [key, path.join(data, name)]));
    const cameraDestDir = path.join(tmpRoot, 'c13-dest');
    for (const dir of [...Object.values(nativeEnv), cameraDestDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    }
    initializeMarker({ argv: ['--native', '--apply'], environment: nativeEnv });
    const notesDir = nativeEnv.NOTES_DIR;
    const timelapseDir = nativeEnv.TIMELAPSE_DIR;
    fs.mkdirSync(path.join(notesDir, 'auth'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(notesDir, 'auth', 'experimental-features.json'), '{"features":{"keeper_ai":false,"blue_whale":true}}\n', { mode: 0o600 });
    fs.mkdirSync(path.join(notesDir, 'fern-habitat', 'observations'), { recursive: true });
    fs.mkdirSync(path.join(notesDir, 'fern-habitat', 'photos'), { recursive: true });
    fs.mkdirSync(path.join(notesDir, 'fern-habitat', 'sensors'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
      default_terrarium: 'fern-habitat',
      terrariums: [{ id: 'fern-habitat', name: 'Fern Habitat', theme: 'tropical', has_camera: false, has_sensors: false, role: 'animal' }]
    }));
    const resident = { id: 'synthetic-resident', name: 'Fern', species: 'Synthetic species', gender: 'unknown_unsexed', gender_confirmed: false, active: true };
    const baseline = migrateLegacyOccupancy({ baseline: { resident, residents: [resident], primary_resident_id: resident.id, care_profiles: [], care_sheet: '', general_instructions: '', enclosure: {}, soil: {}, environment_targets: {}, schedules: {}, cleanup_crew: {}, plants: {} }, installationTimezone: 'Etc/UTC', migrationInstant: '2020-01-01T00:00:00.000Z' });
    fs.writeFileSync(path.join(notesDir, 'fern-habitat', 'enclosure_baseline.json'), JSON.stringify(baseline));
    fs.writeFileSync(path.join(notesDir, 'fern-habitat', 'config.json'), JSON.stringify({ temperatureUnit: 'c' }));
    fs.writeFileSync(path.join(notesDir, 'fern-habitat', 'observations', '2026-12-09-observations.jsonl'), '{"timestamp":"2026-12-09T12:00:00Z","resident_sighted":true}\n');
    fs.writeFileSync(path.join(notesDir, 'fern-habitat', 'photos', 'canopy.jpg'), Buffer.alloc(1024, 1));
    fs.writeFileSync(path.join(notesDir, 'fern-habitat', 'sensors', '2026-12-09-sensors.jsonl'), '{"timestamp":"2026-12-09T12:00:00Z","temperature":24.5}\n');
    fs.writeFileSync(path.join(timelapseDir, 'frame-001.jpg'), Buffer.alloc(2048, 2));

    server = await spawnWorkerServer({
      notesDir,
      timelapseDir,
      workspaceDir: tmpRoot,
      env: {
        ...nativeEnv,
        LOCAL_AUTH_ENABLED: '1',
        BIND_HOST: '127.0.0.1',
        BACKUP_CAMERA_STATUS_JSON: JSON.stringify({
          version: 1, dest: cameraDestDir, scriptMode: 'module', pythonBin: '/usr/bin/python3'
        })
      }
    });

    const ownerPassword = 'synthetic-c11-owner-password!';
    browser = await createSmokePage(test, info, { viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const { page } = browser;
    const { consoleErrors, pageErrors } = errorCapture(page);
    await setupOwner(page, server.baseURL, notesDir, ownerPassword);

    for (const [name, width, height] of [['desktop', 1280, 900], ['mobile', 390, 844]]) {
      await page.setViewportSize({ width, height });
      const healthRequests = [];
      const onReq = req => {
        const u = new URL(req.url());
        if (u.pathname === '/api/backup/export/options') healthRequests.push(`${u.pathname}${u.search}`);
      };
      page.on('request', onReq);

      await page.goto(`${server.baseURL}/?tab=tab-settings&settings=data-support&section=data-protection-section`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      const health = page.locator('#backup-health');
      await expect(health).toBeVisible();
      await expect(health).toContainText('Backup health & storage');
      await expect(health).toContainText('Disabled');
      await expect(health).toContainText('History not inspected');
      await expect(health).toContainText('Scheduling is off');
      await expect(health).toContainText('Source storage breakdown');
      await expect(health.locator('.backup-health-storage-row')).toHaveCount(5);
      await expect(health).toContainText('2 KiB');
      await expect(health).toContainText('1 KiB');
      await expect(health).toContainText('Filesystem headroom');
      await expect(health.locator('.backup-health-pool-card')).not.toHaveCount(0);
      await expect(health).toContainText('Raw camera repository');
      await expect(health.locator('.btn.primary')).toHaveCount(0);
      await expect(page.locator('#backup-health + #backup-retention + #backup-selective')).toHaveCount(1);
      await expect(page.locator('#btn-download-backup')).toBeVisible();

      // Explicit read-only C13 check via Check camera repository button
      const checkCamBtn = health.getByRole('button', { name: 'Check camera repository' });
      await expect(checkCamBtn).toBeEnabled();
      await checkCamBtn.click();
      await expect(health).toContainText('No verified points');
      await expect(health).toContainText('0 points');
      await expect(health).toContainText('Camera media only. This is not a complete Gaia backup.');
      expect(healthRequests).toEqual(expect.arrayContaining([
        '/api/backup/export/options?include_health=1',
        '/api/backup/export/options?include_health=1&include_camera_status=1'
      ]));

      // Focus-safe manual refresh
      const refreshBtn = page.locator('#backup-health-refresh');
      await refreshBtn.focus();
      await refreshBtn.press('Enter');
      await expect(page.locator('#backup-health-status')).toContainText('Snapshot updated');
      await expect(refreshBtn).toBeFocused();
      await page.evaluate(() => document.activeElement?.blur());

      expect(await health.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await health.scrollIntoViewIfNeeded();
      await health.screenshot({ path: info.outputPath(`backup-health-live-${name}.png`), animations: 'disabled' });
      page.off('request', onReq);
    }
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
    await browser.cleanup();
    browser = null;
  } finally {
    if (browser) await browser.cleanup();
    if (server) await stopWorkerServer(server);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
