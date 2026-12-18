const fs = require('fs');
const path = require('path');
const { chromium, expect, test } = require('@playwright/test');
const { OCCUPIED_TERRARIUM, notesDir } = require('./seed-occupied-fixture');
const { contextEpoch } = require('../../lib/occupancy-authority');

function writeBaselineFile(terrariumId, baseline) {
  fs.writeFileSync(
    path.join(notesDir, terrariumId, 'enclosure_baseline.json'),
    JSON.stringify(baseline, null, 2)
  );
}

function localDateStr() {
  const now = new Date();
  return [now.getUTCFullYear(), String(now.getUTCMonth() + 1).padStart(2, '0'), String(now.getUTCDate()).padStart(2, '0')].join('-');
}

// A habitat-only observation (no resident_sighted/resident_sightings fields at all) with real
// color/moisture data, so Trends has at least one non-empty bucket -- otherwise the whole Trends
// tab shows one combined "No trend data yet" message before ever reaching the resident-activity
// chart's own capability-empty branch this journey is proving.
function writeHabitatObservation(terrariumId, date = localDateStr()) {
  const dir = path.join(notesDir, terrariumId, 'observations');
  fs.mkdirSync(dir, { recursive: true });
  const entry = {
    image: '',
    image_time: `${date}T09:00:00.000Z`,
    observation: { timestamp: '09:00', summary: 'Habitat-only capture, no active resident.' },
    color: { green_pct: 62, yellow_pct: 4, brown_pct: 2 },
    condensation: { fog_pct: 5, status: 'none' }
  };
  fs.writeFileSync(path.join(dir, `${date}-observations.jsonl`), `${JSON.stringify(entry)}\n`);
}

async function stubExternalAssets(context) {
  await context.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await context.route('**/api/sensors/map', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ probes: [] }) }));
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await context.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
}

async function openTab(page, tabId) {
  await page.locator(`.tab-btn[data-tab="${tabId}"]`).click();
  await expect(page.locator(`#${tabId}`)).toHaveClass(/active/);
}

async function openResidentsCare(page) {
  await openTab(page, 'tab-settings');
  const chip = page.locator('#settings-subpage-chip-residents-care');
  await chip.click();
  await expect(chip).toHaveAttribute('aria-current', 'page');
}

async function createResidentlessTerrarium(page, name) {
  const response = await page.request.post('/api/terrariums', {
    data: { name, theme: 'tropical', hasCamera: false, hasSensors: false, occupancy: 'residentless' }
  });
  expect(response.ok()).toBeTruthy();
  const { created: terrariumId } = await response.json();
  return terrariumId;
}

async function submitLifecycleModal(page, endpoint) {
  const lifecycleModal = page.locator('#resident-lifecycle-modal');
  const responsePromise = page.waitForResponse(response =>
    response.url().includes(endpoint) && response.request().method() === 'POST');
  await page.locator('#resident-lifecycle-modal-submit').click();
  const response = await responsePromise;
  expect(response.ok()).toBeTruthy();
  const result = await response.json();
  expect(result.authority).toBeDefined();
  await expect(lifecycleModal).toBeHidden();
  return result;
}

async function createResidentThroughUi(page, name, species, makePrimary = false) {
  await page.locator('#btn-add-resident').click();
  const lifecycleModal = page.locator('#resident-lifecycle-modal');
  await expect(lifecycleModal).toBeVisible();
  await page.locator('#lifecycle-create-name').fill(name);
  await page.locator('#lifecycle-create-species').fill(species);
  if (makePrimary) await page.locator('#lifecycle-create-primary').check();
  return submitLifecycleModal(page, '/api/residents');
}

async function archiveResidentThroughUi(page, residentId, reason) {
  await page.locator(`#resident-roster .resident-card[data-resident-id="${residentId}"] .resident-archive`).click();
  await expect(page.locator('#resident-lifecycle-modal')).toBeVisible();
  await page.locator('#lifecycle-archive-reason').selectOption(reason);
  return submitLifecycleModal(page, `/api/residents/${encodeURIComponent(residentId)}/archive`);
}

async function reactivateResidentThroughUi(page, residentId, makePrimary = false) {
  await page.locator(`#resident-roster-archived .resident-card[data-resident-id="${residentId}"] .resident-reactivate`).click();
  await expect(page.locator('#resident-lifecycle-modal')).toBeVisible();
  if (makePrimary) await page.locator('#lifecycle-reactivate-primary').check();
  return submitLifecycleModal(page, `/api/residents/${encodeURIComponent(residentId)}/reactivate`);
}

async function succeedPrimaryResidentThroughUi(page, reason, name, species) {
  await page.locator('#btn-start-succession').click();
  await expect(page.locator('#resident-lifecycle-modal')).toBeVisible();
  await page.locator('#lifecycle-succession-reason').selectOption(reason);
  await page.locator('#lifecycle-succession-name').fill(name);
  await page.locator('#lifecycle-succession-species').fill(species);
  return submitLifecycleModal(page, '/api/residents/succession');
}

async function readBaselineData(page, terrariumId) {
  const response = await page.request.get(`/api/baseline?terrarium=${encodeURIComponent(terrariumId)}`);
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  expect(body.data).toBeDefined();
  return body.data;
}

function residentTopology(authority) {
  return {
    primary_resident_id: authority.primary_resident_id,
    residents: authority.residents.map(({ id, active, archive_reason, arrival_date, departure_date }) => ({
      id,
      active,
      archive_reason: archive_reason ?? null,
      arrival_date: arrival_date ?? null,
      departure_date: departure_date ?? null
    })),
    periods: authority.periods
  };
}

function withoutEmptyReferenceScores(resident) {
  const copy = { ...resident };
  if (!Object.keys(copy.reference_photo_scores || {}).length) delete copy.reference_photo_scores;
  return copy;
}

async function saveResidentProfileAndCheckTopology(page, terrariumId, expectedAuthority, residentId, field, value) {
  const expectedTopology = residentTopology(expectedAuthority);
  const card = page.locator(`#resident-roster .resident-card[data-resident-id="${residentId}"]`);
  await card.locator(`[data-resident-field="${field}"]`).fill(value);

  const saveResponsePromise = page.waitForResponse(response =>
    response.url().includes('/api/baseline') && response.request().method() === 'POST');
  await page.locator('#btn-save-baseline').click();
  const saveResponse = await saveResponsePromise;
  expect(saveResponse.ok()).toBeTruthy();
  const saveResult = await saveResponse.json();
  expect(saveResult.data).toBeDefined();
  expect(JSON.parse(saveResponse.request().postData()).residents.map(resident => resident.id))
    .toEqual(expectedAuthority.residents.map(resident => resident.id));
  expect(residentTopology(saveResult.data)).toEqual(expectedTopology);
  expect(saveResult.data.residents.find(resident => resident.id === residentId)[field]).toBe(value);
  expectedAuthority.residents.filter(resident => resident.active === false).forEach(resident => {
    expect(withoutEmptyReferenceScores(saveResult.data.residents.find(saved => saved.id === resident.id)))
      .toEqual(withoutEmptyReferenceScores(resident));
  });

  const afterSave = await readBaselineData(page, terrariumId);
  expect(residentTopology(afterSave)).toEqual(expectedTopology);
  await page.reload({ waitUntil: 'networkidle' });
  await openResidentsCare(page);
  const afterReload = await readBaselineData(page, terrariumId);
  expect(residentTopology(afterReload)).toEqual(expectedTopology);
  expect(afterReload.residents.find(resident => resident.id === residentId)[field]).toBe(value);
  await expect(page.locator(`#resident-roster .resident-card[data-resident-id="${residentId}"] [data-resident-field="${field}"]`))
    .toHaveValue(value);
  return { saved: saveResult.data, afterSave, afterReload };
}

async function expandSettingsSection(page, selector) {
  const toggle = page.locator(`${selector} .settings-section-toggle`);
  await expect(toggle).toHaveAttribute('aria-expanded', /^(true|false)$/);
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
}

async function switchBaselineSettingsPageWithEdits(page, subPageId) {
  const chip = page.locator(`#settings-subpage-chip-${subPageId}`);
  await chip.click();
  const confirmation = page.locator('#system-dialog-modal');
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText('Your edits will stay in the form');
  await confirmation.locator('#system-dialog-confirm').click();
  await expect(chip).toHaveAttribute('aria-current', 'page');
}

// One shared browser context/page across every test in this file (workers: 1, fullyParallel:
// false): the resident-less/ambiguous/unavailable terrariums built by earlier tests remain in the
// switcher for later ones, exactly like a real keeper's growing registry.
test.describe.configure({ mode: 'serial' });
let browser;
let context;
let page;

test.beforeAll(async () => {
  browser = await chromium.launch();
});

test.afterAll(async () => {
  await browser.close();
});

test.beforeEach(async () => {
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await stubExternalAssets(context);
  page = await context.newPage();
});

test.afterEach(async () => {
  await context.close();
});

test('an existing occupied enclosure (migrated at pre-serve activation) keeps working normally under the integrated cutover', async () => {
  const browserErrors = [];
  page.on('console', message => { if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`); });
  page.on('pageerror', error => browserErrors.push(`page: ${error.message}`));

  await page.goto(`/?terrarium=${OCCUPIED_TERRARIUM.id}`, { waitUntil: 'networkidle' });
  await expect(page.locator('#terrarium-logo-name')).toHaveText(OCCUPIED_TERRARIUM.name);

  await openTab(page, 'tab-settings');
  await page.locator('#settings-subpage-chip-residents-care').click();
  await expect(page.locator('#resident-roster [data-resident-field="name"]')).toHaveValue('Gaia');
  await expect(page.locator('#resident-roster [data-resident-field="species"]')).toHaveValue('Abronia graminea');
  // EV-01B: pre-serve activation migrates every baseline to a real occupancy authority
  // (context_epoch present), so lifecycle actions are live for an existing, already-populated
  // roster -- the frozen EV-01A2 topology lock only applied to a baseline with no authority at
  // all. Add/Archive are enabled; the topology-lock note is gone.
  await expect(page.locator('#btn-add-resident')).toBeEnabled();
  await expect(page.locator('.resident-archive').first()).toBeEnabled();
  await expect(page.locator('.resident-remove')).toHaveCount(0);
  await expect(page.locator('#resident-roster-topology-note')).toBeHidden();
  await expect(page.locator('.resident-primary-badge')).toContainText('Primary');

  // Dialog semantics: opening Archive on the sole active resident asks for a reason/date but
  // never a replacement primary (there is no other active resident to become primary), and
  // Cancel leaves the roster and authority untouched.
  await page.locator('.resident-archive').first().click();
  const lifecycleModal = page.locator('#resident-lifecycle-modal');
  await expect(lifecycleModal).toBeVisible();
  await expect(page.locator('#resident-lifecycle-modal-title')).toHaveText('Archive Gaia');
  await expect(page.locator('#lifecycle-archive-reason')).toBeVisible();
  await expect(page.locator('#lifecycle-archive-replacement')).toHaveCount(0);
  await page.locator('#resident-lifecycle-modal-cancel').click();
  await expect(lifecycleModal).toBeHidden();
  await expect(page.locator('#resident-roster [data-resident-field="name"]')).toHaveValue('Gaia');

  await openTab(page, 'tab-timeline');
  await expect(page.locator('#sighting-container')).toHaveCount(0);

  expect(browserErrors).toEqual([]);
});

test('active resident headers fit at 320px and bottom actions stay full-width touch targets', async () => {
  const created = await page.request.post('/api/terrariums', {
    data: { name: 'Narrow Roster', theme: 'tropical', hasCamera: false, hasSensors: false, occupancy: 'residentless' }
  });
  expect(created.ok()).toBeTruthy();
  const { created: terrariumId } = await created.json();
  await page.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await openTab(page, 'tab-settings');
  await page.locator('#settings-subpage-chip-residents-care').click();

  for (const name of ['Fern', 'Moss']) {
    await page.locator('#btn-add-resident').click();
    await page.locator('#lifecycle-create-name').fill(name);
    await page.locator('#lifecycle-create-species').fill('Phelsuma grandis');
    await page.locator('#resident-lifecycle-modal-submit').click();
    await expect(page.locator('#resident-lifecycle-modal')).toBeHidden();
  }

  await page.setViewportSize({ width: 320, height: 844 });
  const cards = page.locator('#resident-roster .resident-card');
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0).locator('.resident-card-title')).toHaveText('★ Primary');
  await expect(cards.nth(1).locator('.resident-card-title')).toHaveText('Resident 2');
  for (const card of await cards.all()) {
    await expect(card.locator('.resident-card-header .resident-archive')).toHaveCount(0);
    await expect(card.locator('.resident-archive')).toHaveCount(1);
    const layout = await card.evaluate(element => {
      const rect = selector => element.querySelector(selector).getBoundingClientRect();
      const header = element.querySelector('.resident-card-header');
      const title = element.querySelector('.resident-card-title');
      const headerRect = header.getBoundingClientRect();
      const titleRect = title.getBoundingClientRect();
      const actions = rect('.resident-card-actions');
      const weight = rect('.resident-weight-action');
      const archive = rect('.resident-archive');
      return {
        headerWidth: header.clientWidth,
        headerScrollWidth: header.scrollWidth,
        titleWidth: title.clientWidth,
        titleScrollWidth: title.scrollWidth,
        headerLeft: headerRect.left,
        headerRight: headerRect.right,
        titleLeft: titleRect.left,
        titleRight: titleRect.right,
        actionsWidth: actions.width,
        weightWidth: weight.width,
        archiveWidth: archive.width,
        weightBottom: weight.bottom,
        archiveTop: archive.top,
        archiveHeight: archive.height,
        touchTarget: parseFloat(getComputedStyle(element).getPropertyValue('--touch-target-min'))
      };
    });
    expect(layout.headerScrollWidth).toBeLessThanOrEqual(layout.headerWidth);
    expect(layout.titleScrollWidth).toBeLessThanOrEqual(layout.titleWidth);
    expect(layout.titleLeft).toBeGreaterThanOrEqual(layout.headerLeft);
    expect(layout.titleRight).toBeLessThanOrEqual(layout.headerRight);
    expect(layout.headerRight).toBeLessThanOrEqual(320);
    expect(layout.archiveHeight).toBeGreaterThanOrEqual(layout.touchTarget);
    expect(layout.archiveWidth).toBeGreaterThanOrEqual(layout.touchTarget);
    expect(layout.weightWidth).toBeCloseTo(layout.actionsWidth, 0);
    expect(layout.archiveWidth).toBeCloseTo(layout.actionsWidth, 0);
    expect(layout.archiveTop).toBeGreaterThan(layout.weightBottom);
  }
  const reviewPath = test.info().outputPath('resident-actions-320px.png');
  await cards.first().locator('.resident-card-actions').screenshot({ path: reviewPath, animations: 'disabled' });
  await test.info().attach('resident-actions-320px', { path: reviewPath, contentType: 'image/png' });
});

test('creating a resident-less enclosure through the onboarding wizard yields the complete calm "No active residents" experience', async () => {
  const browserErrors = [];
  page.on('console', message => { if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`); });
  page.on('pageerror', error => browserErrors.push(`page: ${error.message}`));

  const terrariumsBefore = await page.request.get('/api/terrariums');
  expect(terrariumsBefore.ok()).toBeTruthy();

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await openTab(page, 'tab-settings');
  await page.locator('#settings-subpage-chip-setup-hardware').click();
  await page.locator('#manage-terrariums-section .settings-section-toggle').click();
  await page.locator('#btn-open-onboarding').click();

  const overlay = page.locator('#onboarding-overlay');
  await expect(overlay).toBeVisible();
  await page.fill('#ob-name', 'Plant-only Vivarium');
  // A camera is configured so the Reports/Timeline/Trends surfaces below reach the resident-
  // context checks at all (camera-not-configured is a separate, higher-priority capability gate
  // checked first, and is not itself the thing this journey is proving).
  await page.locator('#ob-camera').check();
  await page.click('#onboarding-next');

  // Step 2: the explicit resident-less choice. Default-on switch keeps the occupied path a single
  // click away; unchecking it is the one intentional resident-less signal.
  const hasResidentSwitch = page.locator('#ob-has-resident');
  await expect(hasResidentSwitch).toBeChecked();
  await expect(page.locator('#ob-resident-fields')).toBeVisible();
  await hasResidentSwitch.uncheck();
  await expect(page.locator('#ob-resident-fields')).toBeHidden();
  await expect(page.locator('#ob-residentless-note')).toBeVisible();
  // Species stays blank -- Next must not be blocked by it once resident-less is chosen.
  await expect(page.locator('#ob-species')).toHaveValue('');
  await page.click('#onboarding-next');

  await expect(page.locator('#ob-care-sheet-fields')).toBeHidden();
  await expect(page.locator('#ob-care-sheet-residentless-note')).toBeVisible();

  const creationRequest = page.waitForResponse(response => response.url().endsWith('/api/terrariums') && response.request().method() === 'POST');
  await page.click('#onboarding-create');
  const created = await creationRequest;
  expect(created.ok()).toBeTruthy();
  const createdBody = JSON.parse(created.request().postData());
  expect(createdBody).toMatchObject({ name: 'Plant-only Vivarium', occupancy: 'residentless' });
  expect(createdBody).not.toHaveProperty('species');
  expect(createdBody).not.toHaveProperty('resident');

  await expect(overlay).toBeHidden();
  const selectedDate = await page.locator('#date-select').inputValue();
  writeHabitatObservation('plant-only-vivarium', selectedDate);

  // Header/switcher: a habitat descriptor, never a resident/species fallback.
  await expect(page.locator('#terrarium-logo-name')).toHaveText('Plant-only Vivarium');
  await page.locator('#terrarium-picker-trigger').click();
  const switcherOption = page.locator('.terrarium-picker-option', { hasText: 'Plant-only Vivarium' });
  await expect(switcherOption).toBeVisible();
  await expect(switcherOption).not.toContainText(/resident/i);
  await page.keyboard.press('Escape');

  const today = selectedDate;
  await page.request.post(`/api/caretaker-note?terrarium=plant-only-vivarium`, {
    data: { date: today, note: 'Evergreen browser journey marker.' }
  });

  // Timeline: no identity actions/controls anywhere (nothing to review without an active resident).
  await openTab(page, 'tab-timeline');
  await page.locator('[data-timeline-refresh]').click();
  await expect(page.locator('#timeline-list')).toContainText('Evergreen browser journey marker.');
  await expect(page.locator('#report-content, #confirm-sightings-section')).toHaveCount(0);
  await expect(page.locator('.resident-sighting-review')).toHaveCount(0);
  await expect(page.locator('.resident-activity-filter-strip')).toHaveCount(0);

  // Trends: the resident-only chart is irrelevant while the enclosure is known to have no residents.
  await openTab(page, 'tab-trends');
  const residentChartCard = page.locator('.trend-chart-card', { has: page.locator('#chart-resident-activity') });
  await expect(residentChartCard).toBeHidden();
  await expect(residentChartCard.locator('.capability-empty-state')).toHaveCount(0);

  // Settings: continuing capabilities plus real lifecycle authority on an honest empty roster
  // (EV-01B: create-while-empty is live the moment the terrarium exists, not gated behind an
  // existing resident).
  await openTab(page, 'tab-settings');
  await page.locator('#settings-subpage-chip-residents-care').click();
  await expect(page.locator('#resident-roster .empty-state')).toContainText('No active residents');
  await expect(page.locator('#resident-roster .resident-card')).toHaveCount(0);
  await expect(page.locator('#btn-add-resident')).toBeEnabled();
  await expect(page.locator('#resident-roster-topology-note')).toBeHidden();
  await expect(page.locator('#resident-roster-archived-section')).toBeHidden();

  // Create-while-empty dialog semantics: no "make primary" choice is offered (there is no other
  // resident to contest), and a successful create replaces the calm empty state with the new
  // active, primary resident.
  await page.locator('#btn-add-resident').click();
  const lifecycleModal = page.locator('#resident-lifecycle-modal');
  await expect(lifecycleModal).toBeVisible();
  await expect(page.locator('#resident-lifecycle-modal-title')).toHaveText('Add resident');
  await expect(page.locator('#lifecycle-create-primary')).toHaveCount(0);
  await expect(lifecycleModal).toContainText('This will be the primary resident.');
  await page.locator('#lifecycle-create-name').fill('Fern');
  await page.locator('#lifecycle-create-species').fill('Phelsuma grandis');
  await page.locator('#resident-lifecycle-modal-submit').click();
  await expect(lifecycleModal).toBeHidden();
  await expect(page.locator('#resident-roster .resident-card')).toHaveCount(1);
  await expect(page.locator('#resident-roster [data-resident-field="name"]')).toHaveValue('Fern');
  await expect(page.locator('.resident-primary-badge')).toContainText('Primary');
  await expect(page.locator('#resident-roster .empty-state')).toHaveCount(0);

  // Care Profiles and Environment Targets remain fully usable (continuing capability, not gated).
  await page.locator('#settings-subpage-chip-environmental-setup').click();
  await page.locator('#settings-environment-targets .settings-section-toggle').click();
  await expect(page.locator('#target-temp-day-min')).toBeEditable();
  await page.locator('#target-temp-day-min').fill('24');
  await expect(page.locator('#target-temp-day-min')).toHaveValue('24');

  expect(browserErrors).toEqual([]);
});

test('an unavailable resident context renders an explicit, retryable error -- never the calm empty state', async () => {
  const created = await page.request.post('/api/terrariums', {
    data: { name: 'Unavailable Enclosure', theme: 'tropical', hasCamera: false, hasSensors: false, occupancy: 'residentless' }
  });
  expect(created.ok()).toBeTruthy();
  const { created: terrariumId } = await created.json();

  // Corrupt the just-created (currently valid) authority file directly on disk: this simulates a
  // genuinely broken installation state (unsupported/malformed occupancy authority), which the
  // ordinary POST /api/baseline save path would reject before ever writing -- so this write goes
  // straight to the file the server itself reads, exactly like a corrupted file found on disk.
  writeBaselineFile(terrariumId, {
    schema_version: 1,
    primary_resident_id: null,
    resident: null,
    residents: [{ id: 'corrupt', name: 'Corrupt', active: 'yes' }],
    periods: 'not-an-array',
    installation_timezone: 'Etc/UTC',
    provenance: { source: 'evergreen-browser-test' },
    context_epoch: '0'.repeat(64)
  });

  await page.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await openTab(page, 'tab-settings');
  await page.locator('#settings-subpage-chip-residents-care').click();

  const roster = page.locator('#resident-roster');
  await expect(roster.locator('.error-state')).toBeVisible();
  await expect(roster).toContainText('can\u2019t be determined');
  await expect(roster).not.toContainText('No active residents');
  await expect(roster.getByRole('button', { name: 'Retry' })).toBeVisible();
});

test('an ambiguous resident context (overlapping occupancy) renders a distinct, Settings-pointing error', async () => {
  const created = await page.request.post('/api/terrariums', {
    data: { name: 'Ambiguous Enclosure', theme: 'tropical', hasCamera: false, hasSensors: false, occupancy: 'residentless' }
  });
  expect(created.ok()).toBeTruthy();
  const { created: terrariumId } = await created.json();

  // Otherwise-valid authority (a real computed context_epoch, unlike the deliberately-malformed
  // unavailable fixture above) with two residents whose occupancy periods overlap and neither is
  // marked primary: `resolveResidentContextAt` resolves this specific shape to `ambiguous`, not
  // `unavailable`.
  const ambiguousAuthority = {
    schema_version: 1,
    primary_resident_id: null,
    resident: null,
    residents: [
      { id: 'resident-a', name: 'Resident A', species: 'Species A', active: true },
      { id: 'resident-b', name: 'Resident B', species: 'Species B', active: true }
    ],
    periods: [
      { resident_id: 'resident-a', start_date: '2020-01-01' },
      { resident_id: 'resident-b', start_date: '2020-06-01' }
    ],
    installation_timezone: 'Etc/UTC',
    provenance: { source: 'evergreen-browser-test' }
  };
  ambiguousAuthority.context_epoch = contextEpoch(ambiguousAuthority);
  writeBaselineFile(terrariumId, ambiguousAuthority);

  await page.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await openTab(page, 'tab-settings');
  await page.locator('#settings-subpage-chip-residents-care').click();

  const roster = page.locator('#resident-roster');
  await expect(roster.locator('.error-state')).toBeVisible();
  await expect(roster).toContainText('ambiguous');
  await expect(roster).toContainText('Residents & Care');
  await expect(roster).not.toContainText('No active residents');
});

test('resident details preserve canonical roster order after lifecycle and baseline saves', async () => {
  const terrariumId = await createResidentlessTerrarium(page, 'Canonical Roster Order Synthetic');
  const configResponse = await page.request.post(`/api/config?terrarium=${encodeURIComponent(terrariumId)}`, {
    data: { temperatureUnit: 'c' }
  });
  expect(configResponse.ok()).toBeTruthy();

  await page.goto(`/?terrarium=${encodeURIComponent(terrariumId)}`, { waitUntil: 'networkidle' });
  await openResidentsCare(page);

  const firstCreate = await createResidentThroughUi(page, 'Synthetic Alder', 'Synthetic gecko');
  const firstAuthority = firstCreate.authority;
  const firstId = firstAuthority.residents.find(resident => resident.name === 'Synthetic Alder').id;
  expect(firstAuthority.residents.map(resident => resident.id)).toEqual([firstId]);
  expect(firstAuthority.primary_resident_id).toBe(firstId);

  const secondCreate = await createResidentThroughUi(page, 'Synthetic Birch', 'Synthetic gecko', true);
  const secondAuthority = secondCreate.authority;
  const secondId = secondAuthority.residents.find(resident => resident.name === 'Synthetic Birch').id;
  expect(secondAuthority.residents.map(resident => resident.id)).toEqual([firstId, secondId]);
  expect(secondAuthority.primary_resident_id).toBe(secondId);

  await page.locator(`#resident-roster .resident-card[data-resident-id="${firstId}"] .resident-archive`).click();
  const lifecycleModal = page.locator('#resident-lifecycle-modal');
  await expect(lifecycleModal).toBeVisible();
  await page.locator('#lifecycle-archive-reason').selectOption('other');
  const archiveResult = await submitLifecycleModal(page, `/api/residents/${encodeURIComponent(firstId)}/archive`);
  const archivedAuthority = archiveResult.authority;
  expect(archivedAuthority.residents.find(resident => resident.id === firstId)).toMatchObject({ active: false, archive_reason: 'other' });
  expect(archivedAuthority.primary_resident_id).toBe(secondId);
  await expect(lifecycleModal).toBeHidden();

  const thirdCreate = await createResidentThroughUi(page, 'Synthetic Cedar', 'Synthetic gecko');
  const lifecycleAuthority = thirdCreate.authority;
  const thirdId = lifecycleAuthority.residents.find(resident => resident.name === 'Synthetic Cedar').id;
  expect(lifecycleAuthority.residents.map(resident => resident.id)).toEqual([firstId, secondId, thirdId]);
  expect(lifecycleAuthority.primary_resident_id).toBe(secondId);
  expect(lifecycleAuthority.residents.find(resident => resident.id === firstId)).toMatchObject({ active: false, archive_reason: 'other' });
  expect(lifecycleAuthority.periods.find(period => period.resident_id === firstId && period.archive_reason === 'other')).toBeDefined();
  expect(lifecycleAuthority.periods.find(period => period.resident_id === secondId && period.end_at === null)).toMatchObject({ primary: true });

  const expectedTopology = residentTopology(lifecycleAuthority);
  const immediatelyPersisted = await readBaselineData(page, terrariumId);
  expect(residentTopology(immediatelyPersisted)).toEqual(expectedTopology);
  expect(await page.locator('#resident-roster .resident-card').evaluateAll(cards => cards.map(card => card.dataset.residentId)))
    .toEqual([secondId, thirdId]);
  expect(await page.locator('#resident-roster-archived .resident-card').evaluateAll(cards => cards.map(card => card.dataset.residentId)))
    .toEqual([firstId]);

  const primaryCard = page.locator(`#resident-roster .resident-card[data-resident-id="${secondId}"]`);
  await primaryCard.locator('[data-resident-field="name"]').fill('Synthetic Birch Updated');
  await primaryCard.locator('[data-resident-field="origin"]').fill('Synthetic keeper note');
  await primaryCard.locator('[data-resident-field="diet"]').fill('Synthetic test diet');

  await switchBaselineSettingsPageWithEdits(page, 'environmental-setup');
  await expandSettingsSection(page, '#settings-environment-targets');
  await page.locator('#target-temp-day-min').fill('22');
  await page.locator('#target-temp-day-max').fill('25');
  await switchBaselineSettingsPageWithEdits(page, 'bioactive-inventory');
  const bioactiveSwitch = page.locator('#baseline-bioactive');
  if (!(await bioactiveSwitch.isChecked())) await bioactiveSwitch.check();
  await expandSettingsSection(page, '#settings-cleanup-crew-section');
  await page.locator('#cc-isopods').fill('Synthetic enclosure isopod');

  const baselineSavePromise = page.waitForResponse(response =>
    response.url().includes('/api/baseline') && response.request().method() === 'POST');
  await page.locator('#btn-save-baseline').click();
  const baselineSave = await baselineSavePromise;
  expect(baselineSave.request().headers()['x-baseline-revision']).toBe(lifecycleAuthority.context_epoch);
  expect(baselineSave.ok()).toBeTruthy();
  const saveResult = await baselineSave.json();
  expect(saveResult.data).toBeDefined();
  const savedAuthority = saveResult.data;
  const postedDraft = JSON.parse(baselineSave.request().postData());
  expect(postedDraft.residents.map(resident => resident.id)).toEqual([firstId, secondId, thirdId]);
  expect(residentTopology(savedAuthority)).toEqual(expectedTopology);
  expect(withoutEmptyReferenceScores(savedAuthority.residents.find(resident => resident.id === firstId))).toEqual(
    withoutEmptyReferenceScores(lifecycleAuthority.residents.find(resident => resident.id === firstId))
  );
  expect(savedAuthority.residents.find(resident => resident.id === secondId)).toMatchObject({
    name: 'Synthetic Birch Updated',
    origin: 'Synthetic keeper note',
    diet: ['Synthetic test diet']
  });
  expect(savedAuthority.environment_targets.temperature_day.min_c).toBe(22);
  expect(savedAuthority.environment_targets.temperature_day.max_c).toBe(25);
  expect(savedAuthority.cleanup_crew.isopods).toContain('Synthetic enclosure isopod');

  await page.reload({ waitUntil: 'networkidle' });
  await openResidentsCare(page);
  const afterReload = await readBaselineData(page, terrariumId);
  expect(residentTopology(afterReload)).toEqual(expectedTopology);
  expect(withoutEmptyReferenceScores(afterReload.residents.find(resident => resident.id === firstId))).toEqual(
    withoutEmptyReferenceScores(lifecycleAuthority.residents.find(resident => resident.id === firstId))
  );
  expect(afterReload.residents.find(resident => resident.id === secondId)).toMatchObject({
    name: 'Synthetic Birch Updated',
    origin: 'Synthetic keeper note',
    diet: ['Synthetic test diet']
  });
  expect(afterReload.environment_targets.temperature_day.min_c).toBe(22);
  expect(afterReload.environment_targets.temperature_day.max_c).toBe(25);
  expect(afterReload.cleanup_crew.isopods).toContain('Synthetic enclosure isopod');
  await expect(page.locator(`#resident-roster .resident-card[data-resident-id="${secondId}"] [data-resident-field="name"]`))
    .toHaveValue('Synthetic Birch Updated');
  await expect(page.locator('#resident-roster-archived .resident-card').first()).toHaveAttribute('data-resident-id', firstId);
  await expect(page.locator('#resident-roster-archived .resident-card').first()).toContainText('Reason: Other');

  const environmentalChip = page.locator('#settings-subpage-chip-environmental-setup');
  await environmentalChip.click();
  await expect(environmentalChip).toHaveAttribute('aria-current', 'page');
  await expandSettingsSection(page, '#settings-environment-targets');
  await expect(page.locator('#target-temp-day-min')).toHaveValue('22');
  await expect(page.locator('#target-temp-day-max')).toHaveValue('25');
  const inventoryChip = page.locator('#settings-subpage-chip-bioactive-inventory');
  await inventoryChip.click();
  await expect(inventoryChip).toHaveAttribute('aria-current', 'page');
  await expandSettingsSection(page, '#settings-cleanup-crew-section');
  await expect(page.locator('#cc-isopods')).toHaveValue('Synthetic enclosure isopod');

  await openResidentsCare(page);
  const secondProfileSave = await saveResidentProfileAndCheckTopology(
    page, terrariumId, lifecycleAuthority, thirdId, 'origin', 'Synthetic edit after the fresh reload'
  );
  expect(secondProfileSave.saved.residents.find(resident => resident.id === thirdId).origin)
    .toBe('Synthetic edit after the fresh reload');
});

test('resident details preserve canonical roster order after reactivation profile save', async () => {
  const terrariumId = await createResidentlessTerrarium(page, 'Reactivation Roster Synthetic');
  await page.goto(`/?terrarium=${encodeURIComponent(terrariumId)}`, { waitUntil: 'networkidle' });
  await openResidentsCare(page);

  const firstCreate = await createResidentThroughUi(page, 'Reactivation Primary', 'Synthetic gecko');
  const firstId = firstCreate.authority.residents[0].id;
  const secondCreate = await createResidentThroughUi(page, 'Reactivation Archived', 'Synthetic gecko');
  const secondId = secondCreate.authority.residents.find(resident => resident.name === 'Reactivation Archived').id;
  const thirdCreate = await createResidentThroughUi(page, 'Reactivation Companion', 'Synthetic gecko');
  const thirdId = thirdCreate.authority.residents.find(resident => resident.name === 'Reactivation Companion').id;
  expect(thirdCreate.authority.primary_resident_id).toBe(firstId);

  const archived = await archiveResidentThroughUi(page, secondId, 'other');
  expect(archived.authority.residents.find(resident => resident.id === secondId)).toMatchObject({ active: false, archive_reason: 'other' });
  expect(archived.authority.primary_resident_id).toBe(firstId);

  const reactivated = await reactivateResidentThroughUi(page, secondId, true);
  const authority = reactivated.authority;
  expect(authority.residents.map(resident => resident.id)).toEqual([firstId, secondId, thirdId]);
  expect(authority.residents.every(resident => resident.active)).toBe(true);
  expect(authority.primary_resident_id).toBe(secondId);

  const firstPeriods = authority.periods.filter(period => period.resident_id === firstId);
  expect(firstPeriods).toHaveLength(2);
  expect(firstPeriods[0]).toMatchObject({ primary: true });
  expect(firstPeriods[0].end_at).not.toBeNull();
  expect(firstPeriods[1].primary).not.toBe(true);
  expect(firstPeriods[1].end_at).toBeNull();
  const reactivatedPeriods = authority.periods.filter(period => period.resident_id === secondId);
  expect(reactivatedPeriods).toHaveLength(2);
  expect(reactivatedPeriods[0]).toMatchObject({ archive_reason: 'other' });
  expect(reactivatedPeriods[0].primary).not.toBe(true);
  expect(reactivatedPeriods[0].end_at).not.toBeNull();
  expect(reactivatedPeriods[1]).toMatchObject({ primary: true, end_at: null });
  expect(residentTopology(await readBaselineData(page, terrariumId))).toEqual(residentTopology(authority));

  const saved = await saveResidentProfileAndCheckTopology(
    page, terrariumId, authority, secondId, 'origin', 'Synthetic profile edit after reactivation'
  );
  expect(saved.afterReload.primary_resident_id).toBe(secondId);
  expect(saved.afterReload.periods).toEqual(authority.periods);
});

test('resident details preserve canonical roster order after succession profile save', async () => {
  const terrariumId = await createResidentlessTerrarium(page, 'Succession Roster Synthetic');
  await page.goto(`/?terrarium=${encodeURIComponent(terrariumId)}`, { waitUntil: 'networkidle' });
  await openResidentsCare(page);

  const firstCreate = await createResidentThroughUi(page, 'Succession Outgoing', 'Synthetic gecko');
  const outgoingId = firstCreate.authority.residents[0].id;
  const secondCreate = await createResidentThroughUi(page, 'Succession Companion', 'Synthetic gecko');
  const companionId = secondCreate.authority.residents.find(resident => resident.name === 'Succession Companion').id;
  expect(secondCreate.authority.primary_resident_id).toBe(outgoingId);

  const succession = await succeedPrimaryResidentThroughUi(
    page, 'other', 'Succession Incoming', 'Synthetic gecko'
  );
  const authority = succession.authority;
  const incomingId = authority.residents.find(resident => resident.name === 'Succession Incoming').id;
  expect(authority.residents.map(resident => resident.id)).toEqual([outgoingId, companionId, incomingId]);
  expect(authority.residents.find(resident => resident.id === outgoingId)).toMatchObject({ active: false, archive_reason: 'other' });
  expect(authority.primary_resident_id).toBe(incomingId);
  const outgoingPeriod = authority.periods.find(period => period.resident_id === outgoingId);
  expect(outgoingPeriod).toMatchObject({ archive_reason: 'other', primary: true });
  expect(outgoingPeriod.end_at).not.toBeNull();
  const companionPeriod = authority.periods.find(period => period.resident_id === companionId);
  expect(companionPeriod.primary).not.toBe(true);
  expect(companionPeriod.end_at).toBeNull();
  expect(authority.periods.find(period => period.resident_id === incomingId)).toMatchObject({ primary: true, end_at: null });
  expect(residentTopology(await readBaselineData(page, terrariumId))).toEqual(residentTopology(authority));

  const saved = await saveResidentProfileAndCheckTopology(
    page, terrariumId, authority, incomingId, 'origin', 'Synthetic profile edit after succession'
  );
  expect(saved.afterReload.primary_resident_id).toBe(incomingId);
  expect(saved.afterReload.periods).toEqual(authority.periods);
});
