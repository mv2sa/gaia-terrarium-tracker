// Focused issue #589 browser evidence for the migrated Sensor Manage help affordance.
//
// Verifies the real app wiring end to end: the dedicated `button.help-trigger` opens the unified
// tooltip (keyboard focus on desktop, tap-toggle on touch), links it via `aria-describedby`, and
// dismisses on Escape — without any native `title` fallback. Uses only the migrated surface.
const fs = require('fs');
const path = require('path');
const { chromium, expect, test, getSmokeTempDir, getSmokeNotesDir, getSmokeTimelapseDir } = require('./smoke-server-fixture');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');

const NODE_VERSION = 'v9-node-ver-1';

const smokeTerrarium = {
  id: 'smoke-enclosure',
  name: 'Smoke Enclosure',
  theme: 'tropical',
  has_camera: true,
  has_sensors: true,
  resident: 'Smoke Resident',
  species: 'Smoke species'
};

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 1000 },
  { name: 'mobile', width: 390, height: 844 },
  { name: 'narrow', width: 320, height: 900 }
];

function smokeResidentBaseline() {
  const legacy = {
    resident: { id: 'smoke-resident', name: smokeTerrarium.resident, species: smokeTerrarium.species, gender: 'unknown_unsexed', gender_confirmed: false, active: true },
    residents: [{ id: 'smoke-resident', name: smokeTerrarium.resident, species: smokeTerrarium.species, gender: 'unknown_unsexed', gender_confirmed: false, active: true }],
    primary_resident_id: 'smoke-resident',
    care_profiles: [],
    care_sheet: '',
    general_instructions: '',
    enclosure: { dimensions: '', door: '', camera: '', camera_location: 'unknown' },
    soil: { leaf_litter: '', deep_soil: '', drainage: '' },
    environment_targets: {},
    schedules: { main_lights: [], uvb_lights: { bulb: '', last_changed_date: '', timer: [] }, fogger: [], mist_king: [], ventilation: { fans: '', airflow: '', timer: [] } },
    cleanup_crew: { springtails: [], isopods: [], other: [] },
    plants: { background: [], cork_mounted: [], ground: [] }
  };
  return migrateLegacyOccupancy({ baseline: legacy, installationTimezone: 'Etc/UTC', migrationInstant: '2020-01-01T00:00:00.000Z' });
}

function seedSmokeWorkspace() {
  const notesDir = getSmokeNotesDir();
  const timelapseDir = getSmokeTimelapseDir();
  // Reset only fixture data; never wipe the live server's data root or upload staging.
  fs.mkdirSync(notesDir, { recursive: true });
  fs.mkdirSync(timelapseDir, { recursive: true });

  const terrariumDir = path.join(notesDir, smokeTerrarium.id);
  if (fs.existsSync(terrariumDir)) {
    fs.rmSync(terrariumDir, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(terrariumDir, 'observations'), { recursive: true });
  fs.mkdirSync(path.join(terrariumDir, 'photos'), { recursive: true });
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
    default_terrarium: smokeTerrarium.id,
    terrariums: [smokeTerrarium]
  }, null, 2));
  fs.writeFileSync(
    path.join(terrariumDir, 'enclosure_baseline.json'),
    JSON.stringify(smokeResidentBaseline(), null, 2)
  );
}

async function stubExternalAssets(context) {
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await context.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
}

async function openSensorAssignmentSection(page) {
  const section = page.locator('#sensor-assignment-section');
  await expect(section).toBeVisible();
  if (await section.evaluate(el => el.classList.contains('collapsed'))) {
    await section.locator('.settings-section-toggle').click();
  }
  await expect(section.locator('#sensor-assignment-body')).toBeVisible();
}

test.describe('Sensor Manage help affordance tooltip migration (#589)', () => {
  for (const viewport of VIEWPORTS) {
    test(`opens the unified tooltip from the row help button and dismisses on Escape (${viewport.name})`, async ({}, testInfo) => {
      const chromiumPath = chromium.executablePath();
      if (!fs.existsSync(chromiumPath)) {
        throw new Error(`Chromium is not installed at ${chromiumPath}; run npx playwright install chromium.`);
      }
      const browser = await chromium.launch();

      seedSmokeWorkspace();

      const context = await browser.newContext({
        baseURL: testInfo?.project?.use?.baseURL || process.env.SMOKE_BASE_URL,
        viewport,
        hasTouch: viewport.name !== 'desktop'
      });
      await stubExternalAssets(context);

      await context.route(/\/api\/sensors\/map(?:\?.*)?$/, route => route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-Sensor-Logical-Series': 'available',
          'X-Sensor-Assignment-Controls': 'enabled'
        },
        body: JSON.stringify([{ node_id: 'node-1', node_version: NODE_VERSION, probes: [{ channel: 0, terrarium: smokeTerrarium.id, label: 'recorded-warm' }], unresolved_operation: null }])
      }));
      await context.route(/\/api\/sensors\/logical-series/, route => route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contract_version: 'sensor-logical-series-browser-v1',
          series: [{ series_id: 'series-a', terrarium_id: smokeTerrarium.id, recorded_label: 'recorded-warm', name: 'Upper ledge', purpose: 'Track upper warmth', name_version: 2, status: 'active' }]
        })
      }));
      await context.route(/\/api\/sensors\/scan/, route => route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channels: [{ channel: 0, detected: true, node_id: 'node-1' }] })
      }));

      const browserErrors = [];
      const page = await context.newPage();
      page.on('console', msg => { if (msg.type() === 'error') browserErrors.push(`console: ${msg.text()}`); });
      page.on('pageerror', err => { browserErrors.push(`page: ${err.message}`); });

      try {
        await page.goto('/', { waitUntil: 'networkidle' });
        await page.locator('.tab-btn[data-tab="tab-settings"]').click();
        await page.waitForLoadState('networkidle');
        await openSensorAssignmentSection(page);

        const section = page.locator('#sensor-assignment-section');
        const row = section.locator('.sensor-series-row');
        await expect(row).toBeVisible();

        const help = row.locator('button.help-trigger');
        await expect(help).toHaveCount(1);
        await expect(help).toHaveAttribute('data-tooltip-touch', 'toggle');
        await expect(help).toHaveAttribute('aria-label', /About the Manage actions/);
        await expect(help).not.toHaveAttribute('title', /.+/);
        expect(await help.evaluate(el => !!el.closest('[role="menu"]'))).toBe(false);
        await help.scrollIntoViewIfNeeded();

        // Inline affordance: the visual box is text-sized, the documented 44x44 effective hit area
        // is the ::after overlay (hit-tested at an expanded edge), and it shares the Manage line.
        const glyph = await help.boundingBox();
        expect(glyph.width).toBeLessThan(44);
        expect(glyph.height).toBeLessThan(44);
        const hitArea = await help.evaluate(el => {
          const style = getComputedStyle(el, '::after');
          return { width: parseFloat(style.width), height: parseFloat(style.height) };
        });
        expect(hitArea.width).toBeGreaterThanOrEqual(44);
        expect(hitArea.height).toBeGreaterThanOrEqual(44);
        expect(await help.evaluate(el => {
          const rect = el.getBoundingClientRect();
          // Probe the far edge of the 44px hit area (not the glyph) so a clipped overlay fails.
          const point = document.elementFromPoint(rect.left + 43, rect.top + rect.height / 2);
          return point === el || el.contains(point);
        })).toBe(true);

        const manage = row.locator('[data-assignment-action="manage-toggle"]');
        const manageBox = await manage.boundingBox();
        expect(Math.abs((glyph.y + glyph.height / 2) - (manageBox.y + manageBox.height / 2))).toBeLessThan(4);
        expect(glyph.x).toBeGreaterThanOrEqual(manageBox.x + manageBox.width);

        const overflow = await section.evaluate(el => ({
          page: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          section: el.scrollWidth > el.clientWidth
        }));
        expect(overflow.page).toBe(false);
        expect(overflow.section).toBe(false);

        const tooltip = page.locator('.tooltip[role="tooltip"][data-visible="true"]');
        if (viewport.name !== 'desktop') {
          // Tap near the far edge of the expanded hit area, not the glyph, so the full 44px
          // effective target is what actually receives the touch.
          await page.touchscreen.tap(glyph.x + 43, glyph.y + glyph.height / 2);
        } else {
          await help.focus();
        }
        await expect(tooltip).toBeVisible();
        await expect(tooltip).toContainText('Remove assignment keeps recorded history');
        const describedBy = await help.getAttribute('aria-describedby');
        expect(describedBy).toBeTruthy();
        await expect(tooltip).toHaveAttribute('id', describedBy.split(/\s+/).pop());

        await page.keyboard.press('Escape');
        await expect(tooltip).toHaveCount(0);

        // The Manage toggle is untouched and still opens the tray.
        await manage.click();
        await expect(manage).toHaveAttribute('aria-expanded', 'true');
        await expect(row.locator('[data-assignment-action="rename"]')).toBeVisible();

        expect(browserErrors).toEqual([]);
      } finally {
        await context.close();
        if (browser) await browser.close();
      }
    });
  }
});
