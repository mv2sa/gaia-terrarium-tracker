const fs = require('fs');
const path = require('path');
const { expect, test } = require('@playwright/test');
const { expectVisualComparison } = require('../visual-comparison-helper');
const { stabilizeMobileRosterOrigin } = require('../helpers/style-guide-capture-origin');

// @visual baselines for the Evergreen EV-01A2 "No active residents" empty state versus the
// unavailable resident-context error state, captured on the same isolated server as the
// functional journey spec (playwright.evergreen.config.js, EVERGREEN_CUTOVER=1 explicit).

const notesDir = path.join(__dirname, '..', '.tmp', 'evergreen-browser', 'notes');

async function stubAssets(page) {
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await page.route('**/api/sensors/map', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ probes: [] }) }));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
}

async function openResidentsCareSettings(page, terrariumId) {
  await page.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await page.locator('.tab-btn[data-tab="tab-settings"]').click();
  await page.locator('#settings-subpage-chip-residents-care').click();
  await expect(page.locator('#resident-roster')).toBeVisible();
  await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });
}

async function compareRoster(page, name, caseId, snapshot) {
  const roster = page.locator('#settings-residents-section');
  const capture = name === 'mobile' ? await stabilizeMobileRosterOrigin(roster) : null;
  try {
    if (capture) await test.info().attach('roster-origin', { body: JSON.stringify(capture.evidence), contentType: 'application/json' });
    await expectVisualComparison(roster, caseId, snapshot, { animations: 'disabled', maxDiffPixelRatio: 0.02 });
  } finally { await capture?.restore(); }
}

for (const [name, viewport] of [
  ['desktop', { width: 1280, height: 900 }],
  ['mobile', { width: 390, height: 844 }]
]) {
  test(`@visual No active residents empty state (Settings roster) ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await stubAssets(page);
    const created = await page.request.post('/api/terrariums', {
      data: { name: `Empty Roster ${name}`, theme: 'tropical', hasCamera: false, hasSensors: false, occupancy: 'residentless' }
    });
    expect(created.ok()).toBeTruthy();
    const { created: terrariumId } = await created.json();

    await openResidentsCareSettings(page, terrariumId);

    await compareRoster(page, name, 'visual:evergreen:empty-residents', `evergreen-empty-residents-${name}.png`);
  });

  test(`@visual Unavailable resident-context error state (Settings roster) ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await stubAssets(page);
    const created = await page.request.post('/api/terrariums', {
      data: { name: `Unavailable ${name}`, theme: 'tropical', hasCamera: false, hasSensors: false, occupancy: 'residentless' }
    });
    expect(created.ok()).toBeTruthy();
    const { created: terrariumId } = await created.json();

    // Corrupt the just-created (currently valid) authority file directly on disk: this simulates
    // a genuinely broken installation state, not a keeper-authored edit going through the normal
    // save-validation path.
    fs.writeFileSync(path.join(notesDir, terrariumId, 'enclosure_baseline.json'), JSON.stringify({
      schema_version: 1,
      primary_resident_id: null,
      resident: null,
      residents: [{ id: 'corrupt', name: 'Corrupt', active: 'yes' }],
      periods: 'not-an-array',
      installation_timezone: 'Etc/UTC',
      provenance: { source: 'evergreen-visual-test' },
      context_epoch: '0'.repeat(64)
    }, null, 2));

    await openResidentsCareSettings(page, terrariumId);

    await compareRoster(page, name, 'visual:evergreen:unavailable-residents', `evergreen-unavailable-residents-${name}.png`);
  });
}
