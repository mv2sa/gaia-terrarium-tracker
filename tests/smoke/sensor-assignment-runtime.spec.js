const fs = require('fs');
const path = require('path');
const { chromium, expect, test, getSmokeTempDir, getSmokeNotesDir, getSmokeTimelapseDir } = require('./smoke-server-fixture');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');

const NODE_VERSION = 'v9-node-ver-1';
const CONTROLS_OFF_PURPOSE = 'Track daytime basking temperatures';
const CONTROLS_ON_PURPOSE = 'Monitor canopy humidity gradient';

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
  { name: 'mobile', width: 390, height: 844 }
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
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({
    contentType: 'text/css',
    body: ''
  }));
  await context.route('https://fonts.gstatic.com/**', route => route.fulfill({
    contentType: 'font/woff2',
    body: ''
  }));
}

async function verifyNoHorizontalOverflow(page, sectionSelector = '#sensor-assignment-section') {
  const metrics = await page.evaluate(selector => {
    const section = document.querySelector(selector);
    return {
      pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      sectionOverflow: section ? section.scrollWidth > section.clientWidth : false
    };
  }, sectionSelector);

  expect(metrics.pageOverflow, 'document horizontal overflow').toBe(false);
  expect(metrics.sectionOverflow, `${sectionSelector} horizontal overflow`).toBe(false);
}

async function verifyMobileTouchTargets(page, containerSelector = '#sensor-assignment-body') {
  const touchTargets = await page.evaluate(selector => {
    const container = document.querySelector(selector);
    if (!container) return [];
    const elements = Array.from(container.querySelectorAll('.sensor-assignment-row-actions button'));
    return elements
      .filter(el => {
        if (el.hidden || el.disabled || el.type === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      })
      .map(el => {
        const rect = el.getBoundingClientRect();
        return {
          tag: el.tagName,
          className: el.className,
          ariaLabel: el.getAttribute('aria-label') || '',
          text: (el.textContent || el.value || '').trim().slice(0, 30),
          width: rect.width,
          height: rect.height
        };
      });
  }, containerSelector);

  if (!touchTargets.length) return;
  for (const target of touchTargets) {
    const desc = `${target.tag}.${target.className} (${target.ariaLabel || target.text})`;
    expect(target.height, `touch target height >= 44px for ${desc}`).toBeGreaterThanOrEqual(44);
    expect(target.width, `touch target width >= 44px for ${desc}`).toBeGreaterThanOrEqual(44);
  }
}

async function openSensorAssignmentSection(page) {
  const section = page.locator('#sensor-assignment-section');
  await expect(section).toBeVisible();
  const isCollapsed = await section.evaluate(el => el.classList.contains('collapsed'));
  if (isCollapsed) {
    const toggle = section.locator('.settings-section-toggle');
    await toggle.click();
  }
  await expect(section.locator('#sensor-assignment-body')).toBeVisible();
}

test.describe('Sensor Assignment Runtime Evidence', () => {
  for (const viewport of VIEWPORTS) {
    test(`Shared label pauses only affected probes (${viewport.name})`, async ({}, testInfo) => {
      const browser = await chromium.launch();
      seedSmokeWorkspace();
      const context = await browser.newContext({ baseURL: testInfo.project.use.baseURL || process.env.SMOKE_BASE_URL, viewport });
      await stubExternalAssets(context);
      const page = await context.newPage();
      const channels = ['Floor', 'Floor (ch2)', 'Floor (ch2)'].map((label, channel) => ({
        channel, label, terrarium: smokeTerrarium.id, detected: true, requires_confirmation: channel > 0
      }));
      const writes = [];
      await context.route(/\/api\/sensors\/(map|scan)(?:\?.*)?$/, route => {
        if (route.request().method() !== 'GET') writes.push(route.request().method());
        return route.fulfill({ json: route.request().url().includes('/scan') ? { channels } : { probes: channels } });
      });
      try {
        await page.goto('/', { waitUntil: 'networkidle' });
        await page.locator('.tab-btn[data-tab="tab-settings"]').click();
        await openSensorAssignmentSection(page);
        const card = page.locator('#sensor-assignment-section');
        await expect(card.locator('[data-calibration-hold]')).toContainText('Verify their labels and calibration');
        const rows = card.locator('.sensor-probe-row');
        await expect(rows.first()).toContainText('Live');
        for (const channel of [1, 2]) {
          await expect(rows.nth(channel)).toContainText('Monitoring paused');
          await expect(rows.nth(channel)).not.toContainText('Live');
        }
        await expect(card.locator('#btn-save-sensor-map')).toBeDisabled();
        expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await card.screenshot({ path: testInfo.outputPath(`label-review-${viewport.name}.png`), animations: 'disabled' });
        expect(writes).toEqual([]);
      } finally { await context.close(); await browser.close(); }
    });

    test(`Map save locks only the review and restores Back and focus on failure (${viewport.name})`, async ({}, testInfo) => {
      const browser = await chromium.launch();
      seedSmokeWorkspace();
      const context = await browser.newContext({ baseURL: testInfo?.project?.use?.baseURL || process.env.SMOKE_BASE_URL, viewport });
      await stubExternalAssets(context);
      const page = await context.newPage();
      const failures = [];
      page.on('pageerror', error => failures.push(error.message));
      let release;
      const waiting = new Promise(resolve => { release = resolve; });
      const saves = [];
      const probes = [{ channel: 0, terrarium: smokeTerrarium.id, label: 'Canopy' }];
      await context.route(/\/api\/sensors\/map(?:\?.*)?$/, async route => {
        if (route.request().method() === 'PUT') {
          saves.push(route.request().postDataJSON());
          if (saves.length === 1) {
            await waiting;
            await route.fulfill({ status: 503, json: { error: 'Request unavailable' } });
            return;
          }
          probes[0].channel = saves[1].probes[0].channel;
          await route.fulfill({ status: 201, json: { result: 'transition' } });
          return;
        }
        await route.fulfill({ status: 200, headers: { 'X-Sensor-Logical-Series': 'unavailable', 'X-Sensor-Assignment-Controls': 'enabled' },
          json: [{ node_id: 'north', node_version: NODE_VERSION, probes, unresolved_operation: null }] });
      });
      await context.route(/\/api\/sensors\/history\/exists/, route => route.fulfill({ json: { probes: [] } }));
      await context.route(/\/api\/sensors\/scan/, route => route.fulfill({ json: { channels: [{ channel: 4, detected: true }] } }));
      const unaffected = async () => {
        await expect(page.locator('#date-select')).toBeEnabled();
        await expect(page.locator('#file-input')).toBeEnabled();
      };
      try {
        await page.goto('/', { waitUntil: 'networkidle' });
        await page.locator('.tab-btn[data-tab="tab-settings"]').click();
        await openSensorAssignmentSection(page);
        const section = page.locator('#sensor-assignment-section');
        const button = action => section.locator(`[data-assignment-action="${action}"]`);
        const channel = section.locator('[data-assignment-field="channel"]');
        await channel.selectOption('4');
        await button('rescan').click();
        await expect(page.locator('#system-dialog-message')).toContainText('Your edits are kept.');
        await page.locator('#system-dialog-confirm').click();
        await expect(channel).toHaveValue('4');
        await expect(section.locator('.sensor-assignment-status')).toHaveText('Live');
        await button('review-save').click();
        const confirm = button('confirm-save');
        await confirm.click();
        await expect(confirm).toHaveText('Saving…');
        await expect(button('review-back')).toBeDisabled();
        await unaffected();
        release();
        await expect(confirm).toBeEnabled();
        await expect(confirm).toBeFocused();
        await expect(button('review-back')).toBeEnabled();
        await unaffected();
        await button('review-back').click();
        await expect(channel).toHaveValue('4');
        await button('review-save').click();
        await confirm.click();
        await expect(channel).toHaveValue('4');
        await unaffected();
        expect(saves).toHaveLength(2);
        expect(saves[1].probes).toEqual([{ channel: 4, terrarium: smokeTerrarium.id, label: 'Canopy' }]);
        expect(failures).toEqual([]);
      } finally {
        release();
        await context.close();
        await browser.close();
      }
    });

    test(`V8 map with exact headers proves persistent visible Channel/Terrarium/Label labels and invalid-label first focus (${viewport.name})`, async ({}, testInfo) => {
      const chromiumPath = chromium.executablePath();
      if (!fs.existsSync(chromiumPath)) {
        throw new Error(`Chromium is not installed at ${chromiumPath}; run npx playwright install chromium.`);
      }
      const browser = await chromium.launch();

      seedSmokeWorkspace();

      const context = await browser.newContext({
        baseURL: testInfo?.project?.use?.baseURL || process.env.SMOKE_BASE_URL,
        viewport
      });

      await stubExternalAssets(context);

      const v8Probes = [
        { channel: 0, terrarium: smokeTerrarium.id, label: 'Warm Side' }
      ];

      await context.route(/\/api\/sensors\/map/, route => route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-Sensor-Logical-Series': 'unavailable'
        },
        body: JSON.stringify([
          {
            node_id: 'node-1',
            node_version: NODE_VERSION,
            probes: v8Probes,
            unresolved_operation: null
          }
        ])
      }));

      await context.route(/\/api\/sensors\/scan/, route => route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channels: [{ channel: 0, detected: true }]
        })
      }));

      const browserErrors = [];
      const page = await context.newPage();
      page.on('console', msg => {
        if (msg.type() === 'error') browserErrors.push(`console: ${msg.text()}`);
      });
      page.on('pageerror', err => {
        browserErrors.push(`page: ${err.message}`);
      });

      try {
        await page.goto('/', { waitUntil: 'networkidle' });
        await expect(page.locator('#terrarium-logo-name')).toHaveText(smokeTerrarium.name);

        const settingsTab = page.locator('.tab-btn[data-tab="tab-settings"]');
        await settingsTab.click();
        await page.waitForLoadState('networkidle');

        await openSensorAssignmentSection(page);

        const section = page.locator('#sensor-assignment-section');
        const row = section.locator('.sensor-assignment-editor-row');
        await expect(row).toBeVisible();

        const channelLabel = row.locator('label:has([data-assignment-field="channel"])');
        const terrariumLabel = row.locator('label:has([data-assignment-field="terrarium"])');
        const labelLabel = row.locator('label:has([data-assignment-field="label"])');

        await expect(channelLabel).toBeVisible();
        await expect(channelLabel).toContainText(/channel/i);
        await expect(terrariumLabel).toBeVisible();
        await expect(terrariumLabel).toContainText('Terrarium');
        await expect(labelLabel).toBeVisible();
        await expect(labelLabel).toContainText('Label');

        const labelInput = row.locator('[data-assignment-field="label"]');
        await expect(labelInput).toHaveValue('Warm Side');

        await labelInput.fill('');
        await labelInput.dispatchEvent('input');

        const reviewBtn = page.locator('[data-assignment-action="review-save"]');
        await reviewBtn.dispatchEvent('click');

        await expect(labelInput).toHaveAttribute('aria-invalid', 'true');
        await expect(labelInput).toBeFocused();

        await verifyNoHorizontalOverflow(page, '#sensor-assignment-section');

        if (viewport.name === 'mobile') {
          await verifyMobileTouchTargets(page, '#sensor-assignment-body');
        }

        expect(browserErrors).toEqual([]);
      } finally {
        await context.close();
        if (browser) await browser.close();
      }
    });

    test(`V9 controls-off map with logical-series available and controls disabled plus delayed non-empty scan (${viewport.name})`, async ({}, testInfo) => {
      const chromiumPath = chromium.executablePath();
      if (!fs.existsSync(chromiumPath)) {
        throw new Error(`Chromium is not installed at ${chromiumPath}; run npx playwright install chromium.`);
      }
      const browser = await chromium.launch();

      seedSmokeWorkspace();

      const context = await browser.newContext({
        baseURL: testInfo?.project?.use?.baseURL || process.env.SMOKE_BASE_URL,
        viewport
      });

      await stubExternalAssets(context);

      let resolveScanPromise;
      const scanPromise = new Promise(resolve => {
        resolveScanPromise = resolve;
      });

      await context.route(/\/api\/sensors\/map/, route => route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-Sensor-Logical-Series': 'available',
          'X-Sensor-Assignment-Controls': 'disabled'
        },
        body: JSON.stringify([
          {
            node_id: 'node-1',
            node_version: NODE_VERSION,
            probes: [{ channel: 0, terrarium: smokeTerrarium.id, label: 'recorded-warm' }],
            unresolved_operation: null
          }
        ])
      }));

      await context.route(/\/api\/sensors\/logical-series/, route => route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contract_version: 'sensor-logical-series-browser-v1',
          series: [
            {
              series_id: 'series-a',
              terrarium_id: smokeTerrarium.id,
              recorded_label: 'recorded-warm',
              name: 'Upper ledge',
              purpose: CONTROLS_OFF_PURPOSE,
              name_version: 2,
              status: 'active'
            }
          ]
        })
      }));

      await context.route(/\/api\/sensors\/scan/, async route => {
        await scanPromise;
        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            channels: [
              { channel: 0, detected: true, node_id: 'node-1' },
              { channel: 3, detected: true, node_id: 'node-1' }
            ]
          })
        });
      });

      const browserErrors = [];
      const page = await context.newPage();
      page.on('console', msg => {
        if (msg.type() === 'error') browserErrors.push(`console: ${msg.text()}`);
      });
      page.on('pageerror', err => {
        browserErrors.push(`page: ${err.message}`);
      });

      try {
        await page.goto('/', { waitUntil: 'networkidle' });
        await expect(page.locator('#terrarium-logo-name')).toHaveText(smokeTerrarium.name);

        const settingsTab = page.locator('.tab-btn[data-tab="tab-settings"]');
        await settingsTab.click();
        await page.waitForLoadState('networkidle');

        await openSensorAssignmentSection(page);

        const section = page.locator('#sensor-assignment-section');
        const body = page.locator('#sensor-assignment-body');

        // Projected name and connection visible
        const row = body.locator('.sensor-assignment-editor-row');
        await expect(body).toContainText('Upper ledge');
        await expect(row.locator('.sensor-series-purpose')).toBeVisible();
        await expect(row.locator('.sensor-series-purpose')).toContainText(CONTROLS_OFF_PURPOSE);
        await expect(body).toContainText('Sensor node 1');
        await expect(body).toContainText('channel 0');

        // Truthful read-only copy
        await expect(body).toContainText('Purpose editing is not available on this sensor contract.');

        // Refresh detection allowed
        const refreshBtn = page.locator('[data-assignment-action="rescan"]');
        await expect(refreshBtn).toBeVisible();
        await expect(refreshBtn).toHaveText(/Refresh detection/i);

        const mutationSelectors = [
          '[data-assignment-action="assign-probe"]',
          '[data-assignment-action="rename"]',
          '[data-assignment-action="reassign"]',
          '[data-assignment-action="change-connection"]',
          '[data-assignment-action="move-cross-node"]',
          '[data-assignment-action="remove-row"]',
          '[data-assignment-action="review-save"]',
          '[data-assignment-action="assign-suggestion"]'
        ];

        for (const selector of mutationSelectors) {
          const count = await page.locator(selector).count();
          if (count > 0) {
            for (let i = 0; i < count; i += 1) {
              await expect(page.locator(selector).nth(i)).toBeHidden();
            }
          }
        }

        // Now resolve delayed scan
        const delayedScanResponse = page.waitForResponse(response => {
          const request = response.request();
          return request.method() === 'GET' && new URL(response.url()).pathname === '/api/sensors/scan';
        });
        resolveScanPromise();
        const scanResponse = await delayedScanResponse;
        await scanResponse.finished();
        expect(scanResponse.ok()).toBe(true);

        // Re-verify after delayed non-empty scan
        await expect(body).toContainText('Upper ledge');
        await expect(row.locator('.sensor-series-purpose')).toBeVisible();
        await expect(row.locator('.sensor-series-purpose')).toContainText(CONTROLS_OFF_PURPOSE);
        await expect(body).toContainText('Purpose editing is not available on this sensor contract.');
        await expect(refreshBtn).toBeVisible();

        for (const selector of mutationSelectors) {
          const count = await page.locator(selector).count();
          if (count > 0) {
            for (let i = 0; i < count; i += 1) {
              await expect(page.locator(selector).nth(i)).toBeHidden();
            }
          }
        }

        await verifyNoHorizontalOverflow(page, '#sensor-assignment-section');

        if (viewport.name === 'mobile') {
          await verifyMobileTouchTargets(page, '#sensor-assignment-body');
        }

        expect(browserErrors).toEqual([]);
      } finally {
        await context.close();
        if (browser) await browser.close();
      }
    });

    test(`V9 controls-on proves logical row actions, visible Change connection Channel label, delayed suggestion, and invalid Rename focus (${viewport.name})`, async ({}, testInfo) => {
      const chromiumPath = chromium.executablePath();
      if (!fs.existsSync(chromiumPath)) {
        throw new Error(`Chromium is not installed at ${chromiumPath}; run npx playwright install chromium.`);
      }
      const browser = await chromium.launch();

      seedSmokeWorkspace();

      const context = await browser.newContext({
        baseURL: testInfo?.project?.use?.baseURL || process.env.SMOKE_BASE_URL,
        viewport
      });

      await stubExternalAssets(context);

      let resolveScanPromise;
      const scanPromise = new Promise(resolve => {
        resolveScanPromise = resolve;
      });

      await context.route(/\/api\/sensors\/map/, route => route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-Sensor-Logical-Series': 'available',
          'X-Sensor-Assignment-Controls': 'enabled'
        },
        body: JSON.stringify([
          {
            node_id: 'node-1',
            node_version: NODE_VERSION,
            probes: [{ channel: 0, terrarium: smokeTerrarium.id, label: 'recorded-warm' }],
            unresolved_operation: null
          }
        ])
      }));

      await context.route(/\/api\/sensors\/logical-series/, route => route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contract_version: 'sensor-logical-series-browser-v1',
          series: [
            {
              series_id: 'series-a',
              terrarium_id: smokeTerrarium.id,
              recorded_label: 'recorded-warm',
              name: 'Upper ledge',
              purpose: CONTROLS_ON_PURPOSE,
              name_version: 2,
              status: 'active'
            }
          ]
        })
      }));

      await context.route(/\/api\/sensors\/scan/, async route => {
        await scanPromise;
        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            channels: [
              { channel: 0, detected: true, node_id: 'node-1' },
              { channel: 3, detected: true, node_id: 'node-1' }
            ]
          })
        });
      });

      const browserErrors = [];
      const mutationRequests = [];
      const page = await context.newPage();
      page.on('console', msg => {
        if (msg.type() === 'error') browserErrors.push(`console: ${msg.text()}`);
      });
      page.on('pageerror', err => {
        browserErrors.push(`page: ${err.message}`);
      });
      page.on('request', req => {
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method()) && req.url().includes('/api/sensors')) {
          mutationRequests.push(`${req.method()} ${req.url()}`);
        }
      });

      try {
        await page.goto('/', { waitUntil: 'networkidle' });
        await expect(page.locator('#terrarium-logo-name')).toHaveText(smokeTerrarium.name);

        const settingsTab = page.locator('.tab-btn[data-tab="tab-settings"]');
        await settingsTab.click();
        await page.waitForLoadState('networkidle');

        await openSensorAssignmentSection(page);

        const section = page.locator('#sensor-assignment-section');
        const row = section.locator('.sensor-assignment-editor-row');
        await expect(row).toBeVisible();
        await expect(row).toContainText('Upper ledge');
        await expect(row.locator('.sensor-series-purpose')).toBeVisible();
        await expect(row.locator('.sensor-series-purpose')).toContainText(CONTROLS_ON_PURPOSE);

        // Logical row actions are grouped behind the single Manage trigger
        const manageBtn = row.locator('[data-assignment-action="manage-toggle"]');
        await expect(manageBtn).toBeVisible();
        await manageBtn.click();
        await expect(manageBtn).toHaveAttribute('aria-expanded', 'true');
        const renameBtn = row.locator('[data-assignment-action="rename"]');
        const reassignBtn = row.locator('[data-assignment-action="reassign"]');
        const changeConnBtn = row.locator('[data-assignment-action="change-connection"]');
        const moveBtn = row.locator('[data-assignment-action="move-cross-node"]');
        const removeBtn = row.locator('[data-assignment-action="remove-row"]');

        await expect(renameBtn).toBeVisible();
        await expect(reassignBtn).toBeVisible();
        await expect(changeConnBtn).toBeVisible();
        await expect(moveBtn).toBeVisible();
        await expect(moveBtn).toBeDisabled();
        await changeConnBtn.focus();
        await page.keyboard.press('ArrowDown');
        await expect(moveBtn).toBeFocused();
        await expect(moveBtn).toHaveAccessibleDescription(/free channel/);
        await page.keyboard.press('Enter');
        await expect(moveBtn).toBeFocused();
        const connections = row.locator('.sensor-manage-group').filter({ has: page.locator('[data-assignment-action="move-cross-node"]') });
        await connections.screenshot({ path: testInfo.outputPath(`move-unavailable-${viewport.name}.png`), animations: 'disabled' });
        await expect(removeBtn).toBeVisible();

        // Regression: open Rename and click Back -> ensure state preservation and no mutations
        await renameBtn.click();
        await expect(section.locator('.sensor-logical-flow')).toBeVisible();
        await section.locator('[data-assignment-action="logical-back"]').click();

        await expect(row).toBeVisible();
        await expect(row).toContainText('Upper ledge');
        await expect(row.locator('.sensor-series-purpose')).toBeVisible();
        await expect(row.locator('.sensor-series-purpose')).toContainText(CONTROLS_ON_PURPOSE);
        await expect(row).toHaveAttribute('data-sensor-row-key');
        await expect(row).not.toHaveAttribute('data-series-id');
        await expect(row).not.toHaveAttribute('data-series-name');
        await expect(row).not.toHaveAttribute('data-series-purpose');
        await expect(row).not.toHaveAttribute('data-name-version');
        await expect(row.locator('[data-assignment-action="manage-toggle"]')).toBeVisible();
        await expect(section).not.toContainText('Logical identity unavailable');
        expect(mutationRequests).toHaveLength(0);

        // Release delayed scan to populate suggestions
        resolveScanPromise();

        await expect(section.locator('.sensor-unassigned-summary')).toContainText('Channel 3');

        // Click Change connection -> verify visible Channel label
        await row.locator('[data-assignment-action="manage-toggle"]').click();
        await changeConnBtn.click();
        const channelLabel = row.locator('label[for^="sensor-connection-"]');
        await expect(channelLabel).toBeVisible();
        await expect(channelLabel).toContainText(/channel/i);

        // Click Rename -> test invalid semantic input and focus
        await row.locator('[data-assignment-action="manage-toggle"]').click();
        await renameBtn.click();
        const logicalFlow = section.locator('.sensor-logical-flow');
        await expect(logicalFlow).toBeVisible();
        await expect(logicalFlow.locator('[data-assignment-role="logical-purpose"]')).toHaveCount(0);
        await expect(logicalFlow).not.toContainText(CONTROLS_ON_PURPOSE);

        const nameInput = logicalFlow.locator('[data-assignment-role="logical-name"]');
        await expect(nameInput).toBeVisible();
        await nameInput.fill('bad\u0007name');
        await nameInput.dispatchEvent('input');

        const reviewRenameBtn = logicalFlow.locator('[data-assignment-action="rename-review"]');
        await reviewRenameBtn.dispatchEvent('click');

        await expect(nameInput).toHaveAttribute('aria-invalid', 'true');
        await expect(nameInput).toBeFocused();

        await verifyNoHorizontalOverflow(page, '#sensor-assignment-section');

        if (viewport.name === 'mobile') {
          await verifyMobileTouchTargets(page, '#sensor-assignment-body');
        }

        expect(browserErrors).toEqual([]);
      } finally {
        await context.close();
        if (browser) await browser.close();
      }
    });

    test(`Cancel remains scoped to the pending move across Close and reload (${viewport.name})`, async ({}, testInfo) => {
      const browser = await chromium.launch();
      seedSmokeWorkspace();
      const context = await browser.newContext({ baseURL: testInfo.project.use.baseURL || process.env.SMOKE_BASE_URL, viewport });
      await stubExternalAssets(context);
      const page = await context.newPage();
      const probes = [{ channel: 0, terrarium: smokeTerrarium.id, label: 'Canopy' }];
      const north = { node_id: 'north', node_version: 'a'.repeat(64), probes, unresolved_operation: null };
      const south = { node_id: 'south', node_version: 'b'.repeat(64), probes: [], unresolved_operation: null };
      let offline = false;
      const writes = [];
      await context.route(/\/api\/sensors\//, async route => {
        const req = route.request(), url = new URL(req.url());
        if (req.method() !== 'GET') {
          const body = req.postDataJSON(); writes.push({ path: url.pathname, body });
          if (url.pathname.endsWith('/cancel')) {
            north.unresolved_operation = null;
            return route.fulfill({ json: { operation_id: body.operation_id, phase: 'cancelled' } });
          }
          north.unresolved_operation = { operation_id: body.operation_id, phase: 'requested', blocked_code: null, intent: 'save', desired_probes: [] };
          return route.fulfill({ status: 201, json: { operation_id: body.operation_id, result: 'transition' } });
        }
        if (url.pathname.endsWith('/map') && offline) return route.fulfill({ status: 503, json: {} });
        if (url.pathname.endsWith('/map')) return route.fulfill({ json: [north, south], headers: {
          'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' } });
        if (url.pathname.endsWith('/logical-series')) return route.fulfill({ json: { contract_version: 'sensor-logical-series-browser-v1',
          series: [{ series_id: 'series-canopy', name: 'Canopy', status: 'active', terrarium_id: smokeTerrarium.id,
            recorded_label: 'Canopy', name_version: 1, purpose: 'Air' }] } });
        return route.fulfill({ json: { channels: [] } });
      });
      const open = async () => {
        await page.locator('.tab-btn[data-tab="tab-settings"]').click();
        await openSensorAssignmentSection(page);
      };
      try {
        await page.goto('/', { waitUntil: 'networkidle' }); await open();
        const section = page.locator('#sensor-assignment-section');
        const action = name => section.locator(`[data-assignment-action="${name}"]`);
        await section.locator('#sensor-canary-node').selectOption({ index: 1 });
        await action('manage-toggle').click(); await action('move-cross-node').click();
        await page.locator('#system-dialog-confirm').click();
        await expect(page.locator('#system-dialog-confirm')).toHaveText('Start the move');
        await page.locator('#system-dialog-confirm').click();
        await expect(action('crossnode-cancel')).toBeVisible();
        await action('crossnode-close').click(); await expect(action('crossnode-close')).toHaveCount(0);
        await expect(action('crossnode-cancel')).toBeVisible();
        await page.reload({ waitUntil: 'networkidle' }); await open();
        await expect(action('crossnode-cancel')).toHaveAccessibleName('Cancel removal on north');
        await verifyNoHorizontalOverflow(page);
        await expect(page.locator('.toast')).toHaveCount(0, { timeout: 8000 });
        await section.screenshot({ path: testInfo.outputPath(`move-cancel-${viewport.name}.png`), animations: 'disabled' });
        offline = true;
        await action('crossnode-check-now').click();
        await expect(section).toContainText('Could not check the move');
        await expect(action('crossnode-cancel')).toHaveCount(0);
        await action('crossnode-close').click();
        await expect(action('crossnode-close')).toHaveCount(0);
        await expect(section.locator('[aria-invalid="true"]')).toHaveCount(0);
        await expect(action('crossnode-cancel')).toHaveCount(0);
        await section.screenshot({ path: testInfo.outputPath(`move-offline-${viewport.name}.png`), animations: 'disabled' });
        offline = false;
        await action('crossnode-check-now').click();
        await expect(action('crossnode-cancel')).toHaveAccessibleName('Cancel removal on north');
        await action('crossnode-cancel').click();
        await expect(section.locator('#sensor-canary-node')).toBeVisible();
        expect(writes.map(w => w.path)).toEqual(['/api/sensors/map', '/api/sensors/map/cancel']);
        expect(writes[1].body).toEqual({ operation_id: writes[0].body.operation_id });
      } finally { await context.close(); await browser.close(); }
    });

    test(`V10 Purpose edit success, validation, stale review, exact requests, and focus (${viewport.name})`, async ({}, testInfo) => {
      const chromiumPath = chromium.executablePath();
      if (!fs.existsSync(chromiumPath)) {
        throw new Error(`Chromium is not installed at ${chromiumPath}; run npx playwright install chromium.`);
      }
      const browser = await chromium.launch();
      seedSmokeWorkspace();
      const context = await browser.newContext({ baseURL: testInfo?.project?.use?.baseURL || process.env.SMOKE_BASE_URL, viewport });
      await stubExternalAssets(context);
      let currentPurpose = 'Describe the upper canopy temperature';
      let purposeVersion = 3;
      const mutations = [];
      await context.route(/\/api\/sensors\/map(?:\?.*)?$/, route => route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-Sensor-Logical-Series': 'available',
          'X-Sensor-Assignment-Controls': 'enabled',
          'X-Sensor-Purpose-Edit': 'enabled'
        },
        body: JSON.stringify([{ node_id: 'opaque-node-z', node_version: NODE_VERSION, probes: [{ channel: 0, terrarium: smokeTerrarium.id, label: 'recorded-upper' }], unresolved_operation: null }])
      }));
      await context.route(/\/api\/sensors\/logical-series(?:\/[^?]+)?(?:\?[^#]*)?$/, async route => {
        const request = route.request();
        if (request.method() === 'POST') {
          mutations.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() });
          if (mutations.length === 2) {
            currentPurpose = 'Latest saved canopy description';
            purposeVersion += 1;
            await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'SENSOR_LOGICAL_PURPOSE_STALE_VERSION' }) });
            return;
          }
          currentPurpose = request.postDataJSON().purpose;
          purposeVersion += 1;
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: 'updated', purpose: currentPurpose, purpose_version: purposeVersion }) });
          return;
        }
        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'application/json', 'X-Sensor-Purpose-Edit': 'enabled' },
          body: JSON.stringify({ contract_version: 'sensor-logical-series-browser-v2', series: [{ series_id: 'series-a', terrarium_id: smokeTerrarium.id, recorded_label: 'recorded-upper', name: 'Upper canopy', purpose: currentPurpose, name_version: 2, status: 'active', purpose_version: purposeVersion }] })
        });
      });
      await context.route(/\/api\/sensors\/scan/, route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ channels: [{ channel: 0, detected: true }, { channel: 3, detected: true }] }) }));
      const browserErrors = [];
      const page = await context.newPage();
      page.on('console', message => { if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`); });
      page.on('pageerror', error => browserErrors.push(`page: ${error.message}`));
      try {
        await page.goto('/', { waitUntil: 'networkidle' });
        await page.locator('.tab-btn[data-tab="tab-settings"]').click();
        await openSensorAssignmentSection(page);
        const section = page.locator('#sensor-assignment-section');
        const row = section.locator('.sensor-series-row');
        await expect(row).toContainText('Upper canopy');
        await expect(row).toContainText(currentPurpose);
        await expect(row.locator('[data-assignment-action="manage-toggle"]')).toHaveCount(1);
        await expect(row).toHaveAttribute('data-sensor-row-key');
        for (const forbidden of ['data-series-id', 'data-node-id', 'data-name-version', 'data-purpose-version']) await expect(row).not.toHaveAttribute(forbidden);
        await expect(section.locator('.sensor-unassigned-summary')).toContainText('Channel 3');

        const manage = row.locator('[data-assignment-action="manage-toggle"]');
        await manage.focus();
        await manage.press('Enter');
        await expect(row.locator('[data-assignment-action="rename"]')).toBeFocused();
        await page.keyboard.press('End');
        await expect(row.locator('[data-assignment-action="remove-row"]')).toBeFocused();
        await page.keyboard.press('Home');
        await expect(row.locator('[data-assignment-action="rename"]')).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(manage).toBeFocused();
        await expect(manage).toHaveAttribute('aria-expanded', 'false');
        await manage.click();
        await row.locator('[data-assignment-action="edit-purpose"]').click();
        const field = section.locator('[data-assignment-role="purpose-value"]');
        await expect(field).toBeFocused();
        await field.fill('');
        await section.locator('[data-assignment-action="purpose-review"]').click();
        await expect(field).toHaveAttribute('aria-invalid', 'true');
        expect(mutations).toHaveLength(0);
        await field.fill('Current upper canopy air temperature');
        await section.locator('[data-assignment-action="purpose-review"]').click();
        const confirm = section.locator('[data-assignment-action="purpose-confirm"]');
        await expect(confirm).toBeFocused();
        await confirm.evaluate(button => { button.click(); button.click(); });
        await expect(row).toContainText('Current upper canopy air temperature');
        expect(mutations).toHaveLength(1);
        expect(mutations[0].path).toBe('/api/sensors/logical-series/series-a/purpose');
        expect(Object.keys(mutations[0].body)).toEqual(['operation_id', 'base_purpose_version', 'purpose']);
        expect(mutations[0].body).toMatchObject({ base_purpose_version: 3, purpose: 'Current upper canopy air temperature' });
        expect(mutations[0].body.operation_id).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/);
        await expect(row.locator('[data-assignment-action="manage-toggle"]')).toBeFocused();

        await row.locator('[data-assignment-action="manage-toggle"]').click();
        await row.locator('[data-assignment-action="edit-purpose"]').click();
        await field.fill('Preserved draft after conflict');
        await section.locator('[data-assignment-action="purpose-review"]').click();
        await section.locator('[data-assignment-action="purpose-confirm"]').click();
        await expect(section).toContainText('Latest saved canopy description');
        await expect(section).toContainText('Preserved draft after conflict');
        expect(mutations).toHaveLength(2);
        await section.locator('[data-assignment-action="purpose-review-stale"]').click();
        await expect(section.locator('[data-assignment-action="purpose-confirm"]')).toBeFocused();
        expect(mutations).toHaveLength(2);
        await section.locator('[data-assignment-action="purpose-confirm"]').click();
        await expect(row).toContainText('Preserved draft after conflict');
        expect(mutations).toHaveLength(3);
        expect(mutations[2].body).toMatchObject({ base_purpose_version: 5, purpose: 'Preserved draft after conflict' });
        await verifyNoHorizontalOverflow(page);
        if (viewport.name === 'mobile') await verifyMobileTouchTargets(page);
        expect(browserErrors.filter(message => !message.includes('status of 409 (Conflict)'))).toEqual([]);
      } finally {
        await context.close();
        if (browser) await browser.close();
      }
    });
  }
});
