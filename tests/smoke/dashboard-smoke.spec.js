const fs = require('fs');
const path = require('path');
const { chromium, expect, test, getSmokeTempDir, getSmokeNotesDir, getSmokeTimelapseDir } = require('./smoke-server-fixture');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');
const smokeTerrarium = { id: 'smoke-enclosure', name: 'Smoke Enclosure', theme: 'tropical', has_camera: true, has_sensors: false, resident: 'Dashboard Resident', species: 'Smoke species' };

const { isAuthProtectedPath } = require('../../lib/auth-data-protection');
const { isReservedOperationalRootName } = require('../../lib/backup-path-policy');

function resetNotesTerrariumEntries(notesDir) {
  for (const entry of fs.readdirSync(notesDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (isAuthProtectedPath(`notes/${entry.name}`) || isReservedOperationalRootName(entry.name)) continue;
    if (entry.name === 'terrariums.json' || entry.isDirectory()) {
      fs.rmSync(path.join(notesDir, entry.name), { recursive: true, force: true });
    }
  }
}

function seedWorkspace(empty = false) {
  const notesDir = getSmokeNotesDir();
  const timelapseDir = getSmokeTimelapseDir();
  // Reset only fixture data; never wipe the live server's data root or upload staging.
  fs.mkdirSync(notesDir, { recursive: true });
  fs.mkdirSync(timelapseDir, { recursive: true });
  resetNotesTerrariumEntries(notesDir);

  const terrariumDir = path.join(notesDir, smokeTerrarium.id);
  if (empty) return;
  fs.mkdirSync(path.join(terrariumDir, 'observations'), { recursive: true });
  fs.mkdirSync(path.join(terrariumDir, 'photos'), { recursive: true });
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({ default_terrarium: smokeTerrarium.id, terrariums: [smokeTerrarium] }));
  const resident = { id: 'dashboard-resident', name: smokeTerrarium.resident, species: smokeTerrarium.species, gender: 'unknown_unsexed', gender_confirmed: false, active: true };
  const baseline = migrateLegacyOccupancy({ baseline: {
    resident, residents: [resident], primary_resident_id: resident.id, care_profiles: [], care_sheet: '', general_instructions: '',
    enclosure: { dimensions: '', door: '', camera: '', camera_location: 'unknown' }, soil: { leaf_litter: '', deep_soil: '', drainage: '' }, environment_targets: {},
    schedules: { main_lights: [], uvb_lights: { bulb: '', last_changed_date: '', timer: [] }, fogger: [], mist_king: [], ventilation: { fans: '', airflow: '', timer: [] } },
    cleanup_crew: { springtails: [], isopods: [], other: [] }, plants: { background: [], cork_mounted: [], ground: [] }
  }, installationTimezone: 'Etc/UTC', migrationInstant: '2020-01-01T00:00:00.000Z' });
  fs.writeFileSync(path.join(terrariumDir, 'enclosure_baseline.json'), JSON.stringify(baseline));
}

async function browserSession(testInfo, viewport = { width: 1280, height: 900 }) {
  const chromiumPath = chromium.executablePath();
  if (!fs.existsSync(chromiumPath)) {
    throw new Error(`Chromium is not installed at ${chromiumPath}; run npx playwright install chromium.`);
  }
  const browser = await chromium.launch();
  const context = await browser.newContext({ baseURL: testInfo?.project?.use?.baseURL || process.env.SMOKE_BASE_URL, viewport });
  await context.route('**/api/sensors/map', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ probes: [] }) }));
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await context.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
  const page = await context.newPage();
  const errors = [], retired = [], reports = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', request => {
    const url = new URL(request.url());
    const { pathname } = url;
    if (pathname === '/api/reports' || pathname === '/api/reports/progress') {
      const passive = request.method() === 'GET' && (pathname === '/api/reports'
        ? url.searchParams.get('archive') === 'weekly' : !url.searchParams.get('reportId'));
      if (!passive) reports.push({ pathname, method: request.method() });
    } else if (/^\/api\/(?:archive(?:\/|$)|report(?:\/|$)|generate-report|context-dump|data-report\/progress|diagnostic(?:\/|$)|oracle|vision|last-sighting|unconfirmed-sightings|catch-up|analyze|beta-privacy-consent|safety\/acceptance|trends(?:$)|care-sheet\/generate|environment-targets\/generate)/.test(pathname)) {
      retired.push(request.url());
    }
  });
  return { browser, page, errors, retired, reports };
}

async function expectReportsIdle(page, reports) {
  await expect(page.locator('#terrarium-logo-name')).toHaveText(smokeTerrarium.name);
  await expect(page.locator('.reports-enclosure-context')).toHaveCount(0);
  await expect(page.locator('#date-select')).toBeHidden();
  expect(reports).toEqual([]);
}

test('retained critical tabs render without browser errors or provider requests', async ({}, testInfo) => {
  seedWorkspace();
  const { browser, page, errors, retired, reports } = await browserSession(testInfo);
  try {
    await page.goto('/?tab=tab-report', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#terrarium-logo-name')).toHaveText(smokeTerrarium.name);
    await expect(page.locator('#tab-overview')).toHaveClass(/active/);
    await expect(page.locator('[data-tab="tab-report"]')).toHaveCount(0);
    const tabs = [
      ['tab-overview', '#tab-overview-heading', '#overview-grid .overview-card'],
      ['tab-timeline', '#btn-caretaker-toggle', '#timeline-list .empty-state'],
      ['tab-trends', '.chart-range-strip', '#sensor-trends-card[aria-busy="false"]'],
      ['tab-reports', '#tab-reports-heading', '#reports-form'],
      ['tab-settings', '#setup-validation-section', '#settings-subpage-chip-setup-hardware[aria-current="page"]']
    ];
    for (const [id, key, ready] of tabs) {
      await page.locator(`[data-tab="${id}"]`).click();
      await expect(page.locator(`#${id}`)).toHaveClass(/active/);
      await expect(page.locator(key)).toBeVisible();
      await expect(page.locator(ready)).toBeVisible();
      if (id === 'tab-reports') await expectReportsIdle(page, reports);
      if (id === 'tab-timeline') await expect(page.locator('#timeline-upload-dropzone')).toBeVisible();
    }
    await page.locator('#settings-subpage-chip-data-support').click();
    await expect(page.locator('#data-report-section, #btn-download-llm-context')).toHaveCount(0);
    await expect(page.locator('#historical-archive-section')).toHaveCount(0);
    await expect(page.locator('#support-diagnostics-section')).toBeVisible();
    await expect(page.locator('#support-diagnostics-section')).toContainText('Download a local, redacted diagnostics bundle');
    await expect(page.locator('#btn-download-diagnostics')).toHaveCount(1);
    expect(reports).toEqual([]);
    expect(retired).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
});

test('camera history and manual notes never render inference or request analysis', async ({}, testInfo) => {
  seedWorkspace();
  const { browser, page, errors, retired } = await browserSession(testInfo, { width: 390, height: 844 });
  try {
    await stubTimeline(page, [
      { id: 'camera', type: 'camera', date: '2026-09-06', media: { thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' }, time: { at: null, basis: 'unknown' }, narrative: 'Retired inference', pending_analysis: true },
      { id: 'note', type: 'note', date: '2026-09-06', time: { at: null }, note: 'A manually entered note' }
    ]);
    await page.goto('/?tab=tab-timeline', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#timeline-list')).toContainText('A manually entered note');
    await expect(page.locator('#timeline-list .timeline-entry-note')).toContainText('Time not recorded');
    await expect(page.locator('#timeline-list .timeline-entry-camera')).toContainText('Capture time unavailable');
    await expect(page.locator('#timeline-list')).not.toContainText('Retired inference');
    await expect(page.locator('.detection-overlay-layer, .feedback-cta')).toHaveCount(0);
    await page.locator('#timeline-list [data-evidence-original]').click();
    await expect(page.locator('#lightbox')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#lightbox')).toBeHidden();
    await page.locator('#btn-caretaker-toggle').click();
    await expect(page.locator('#txt-caretaker-note')).toBeFocused();
    await expect(page.locator('#caretaker-modal input[type="checkbox"]')).toHaveCount(0);
    await page.locator('#btn-caretaker-cancel-secondary').click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(retired).toEqual([]); expect(errors).toEqual([]);
  } finally { await browser.close(); }
});

test('long review dialogs keep content and actions reachable in mobile landscape', async ({}, testInfo) => {
  seedWorkspace();
  const { browser, page } = await browserSession(testInfo, { width: 667, height: 320 });
  try {
    await page.goto('/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.body.classList.contains('app-shell-ready'));
    await page.evaluate(() => { window.showConfirmDialog({ title: 'Review protected export', sections: Array.from({ length: 6 }, (_, index) => ({ heading: `Section ${index + 1}`, body: 'Review the original historical files and their private contents before downloading. '.repeat(4) })), scrollable: true, reviewLabel: 'Protected export review', confirmLabel: 'Download', cancelLabel: 'Cancel' }); });
    const dialog = page.getByRole('dialog', { name: 'Review protected export' });
    await expect(dialog.locator('#system-dialog-message')).toBeFocused();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeInViewport();
    await expect(dialog.getByRole('button', { name: 'Download' })).toBeInViewport();
    await page.keyboard.press('End');
    await expect.poll(() => dialog.locator('#system-dialog-message').evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
  } finally { await browser.close(); }
});

test('failed caretaker note keeps camera frames and a scoped draft retry', async ({}, testInfo) => {
  seedWorkspace();
  const { browser, page } = await browserSession(testInfo, { width: 390, height: 844 });
  let allowNote = false;
  const requests = [];
  await stubTimeline(page, [{ id: 'camera', type: 'camera', date: '2026-09-06', media: { thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' }, time: { at: '2026-09-06T12:00:00Z', basis: 'captured_at' } }]);
  await page.route('**/api/caretaker-note?**', route => {
    requests.push(new URL(route.request().url()));
    return route.fulfill({ status: allowNote ? 200 : 503, contentType: 'application/json', body: JSON.stringify(allowNote ? { note: 'Saved server note' } : { error: 'Unavailable' }) });
  });
  try {
    await page.goto('/?tab=tab-timeline&date=2026-09-06', { waitUntil: 'networkidle' });
    await expect(page.locator('#timeline-list img')).toBeVisible();
    await expect(page.locator('#tab-timeline > [data-caretaker-note-status]')).toContainText('could not be loaded');
    await page.locator('#btn-caretaker-toggle').click();
    await page.locator('#txt-caretaker-note').fill('Unsaved draft');
    await expect(page.locator('#btn-save-note')).toBeDisabled();
    const initialRequests = requests.length;
    allowNote = true;
    await page.locator('#caretaker-modal [data-note-retry]').click();
    await expect(page.locator('#btn-save-note')).toBeEnabled();
    await expect(page.locator('#txt-caretaker-note')).toHaveValue('Unsaved draft');
    await page.locator('#btn-caretaker-cancel-secondary').click();
    await expect(page.locator('#timeline-list img')).toBeVisible();
    await page.locator('#btn-caretaker-toggle').click();
    await expect(page.locator('#txt-caretaker-note')).toHaveValue('Unsaved draft');
    expect(requests).toHaveLength(initialRequests + 1);
    expect(requests.every(url => url.searchParams.get('terrarium') === smokeTerrarium.id && url.searchParams.get('date') === '2026-09-06')).toBe(true);
  } finally { await browser.close(); }
});

test('first-run onboarding opens Overview and retains the camera and note workflow', async ({}, testInfo) => {
  seedWorkspace(true);
  const { browser, page, retired } = await browserSession(testInfo);
  try {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#onboarding-overlay')).toBeVisible();
    await page.fill('#ob-name', 'First Run Enclosure'); await page.click('#onboarding-next');
    await page.fill('#ob-species', 'Smoke species'); await page.click('#onboarding-next'); await page.click('#onboarding-create');
    await expect(page.locator('#onboarding-overlay')).toBeHidden();
    await expect(page.locator('#tab-overview')).toHaveClass(/active/);
    await expect(page.locator('#overview-grid .overview-card')).toContainText('First Run Enclosure');
    await page.locator('[data-tab="tab-timeline"]').click();
    await expect(page.locator('#timeline-list .empty-state')).toBeVisible();
    expect(retired).toEqual([]);
  } finally { await browser.close(); }
});

async function stubTimeline(page, items) {
  await page.route('**/api/timeline?**', route => {
    const query = new URL(route.request().url()).searchParams;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ terrarium_id: query.get('terrarium'), timezone: 'UTC', snapshot_at: '2026-09-06T16:00:00Z', items, sources: { camera: { status: 'available' }, upload: { status: 'available' }, note: { status: 'available' } }, next_cursor: null }) });
  });
}
