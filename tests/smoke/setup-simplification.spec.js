const fs = require('node:fs');
const path = require('node:path');
const { test, expect, getSmokeNotesDir } = require('./smoke-server-fixture');
const { seedTrendsWorkspace } = require('./trends-loading-helpers');
const { contextEpoch } = require('../../lib/occupancy-authority');

const oldId = 'smoke-enclosure';
const getOldFile = () => path.join(getSmokeNotesDir(), oldId, 'enclosure_baseline.json');
const inventory = { soil: { leaf_litter: 'Synthetic litter', deep_soil: { depth: 8, metadata: { keep: true } }, future: { depth: 8 } }, cleanup_crew: { springtails: [{ species: 'Synthetic crew', count: 3, metadata: { note: '<script>retained text</script>' } }, 'text'], future: { keep: true } }, plants: { ground: ['Synthetic fern'], future: { keep: [1, 2] } } };
async function saved(request, id) {
  const response = await request.get(`/api/baseline?terrarium=${id}`);
  expect(response.ok()).toBe(true);
  const result = await response.json();
  return result.data || result;
}
async function openInventory(page, id, section = '') {
  await page.goto(`/?terrarium=${id}&tab=tab-settings&settings=bioactive-inventory${section ? `&section=${section}` : ''}`, { waitUntil: 'networkidle' });
  await expect(page.locator('#btn-save-baseline')).toBeEnabled();
  await expect(page.locator('#baseline-bioactive')).toBeVisible();
}
async function save(page) {
  const response = page.waitForResponse(r => r.url().includes('/api/baseline?') && r.request().method() === 'POST');
  await page.locator('#btn-save-baseline').click();
  expect((await response).ok()).toBe(true);
  await expect(page.locator('#btn-save-baseline')).toBeEnabled();
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
}

for (const width of [320, 1280]) {
  test(`EX05 composed persistence, restored inventory and setup at ${width}px`, async ({ page, request }, info) => {
    test.setTimeout(120_000);
    seedTrendsWorkspace();
    const experimental = await request.put('/api/experimental-features', { data: { feature: 'blue_whale', enabled: true } });
    expect(experimental.status()).toBe(200);
    expect(await experimental.json()).toEqual({ features: { keeper_ai: false, blue_whale: true } });
    const original = JSON.parse(fs.readFileSync(getOldFile(), 'utf8'));
    // Synthetic pre-EX05 authority: no bioactive field. All writes below use real public APIs.
    const seeded = { ...original, ...inventory };
    seeded.context_epoch = contextEpoch(seeded);
    fs.writeFileSync(getOldFile(), JSON.stringify(seeded));
    await page.setViewportSize({ width, height: 900 });
    await page.route('**/api/sensors/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ probes: [], channels: [] }) }));
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ body: '', contentType: 'text/css' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ body: '' }));
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const writes = [];
    page.on('request', r => { if (r.url().includes('/api/baseline?') && r.method() === 'POST') writes.push(r); });
    await openInventory(page, oldId);
    const toggle = page.getByRole('switch', { name: 'Bioactive', exact: true });
    await expect(toggle).toBeChecked();
    await page.locator('#settings-substrate-section .settings-section-toggle').click();
    await page.getByLabel('Leaf Litter Layer', { exact: true }).fill('Unsaved synthetic litter');
    for (const section of ['settings-cleanup-crew-section', 'settings-plant-inventory-section']) {
      await page.locator(`#${section} .settings-section-toggle`).click();
    }
    await expect(page.locator('#cc-springtails')).toHaveValue('text');
    await expect(page.locator('#cc-springtails-retained')).toContainText('Synthetic crew');
    await expect(page.locator('#cc-springtails-retained script')).toHaveCount(0);
    await expect(page.locator('#soil-deep')).toHaveAttribute('readonly', '');
    await page.locator('#cc-springtails').fill('Edited plain entry\nAppended plain entry');
    const measurement = await page.locator('#settings-bioactive-section .form-check, [data-bioactive-inventory] .settings-section-toggle, [data-bioactive-inventory] input, [data-bioactive-inventory] textarea, #btn-save-baseline').evaluateAll(nodes => {
      const targets = nodes.map(node => ({
        id: node.id || node.closest('.settings-section')?.id,
        height: node.getBoundingClientRect().height,
        width: node.getBoundingClientRect().width
      }));
      const scrollFit = document.documentElement.scrollWidth <= window.innerWidth;
      return { targets, scrollFit };
    });
    const targets = measurement.targets;
    expect(targets.every(target => target.height >= 44 && target.width >= 44), JSON.stringify(targets)).toBe(true);
    expect(measurement.scrollFit).toBe(true);
    await info.attach('production-bioactive-target-measurements', { body: JSON.stringify(targets, null, 2), contentType: 'application/json' });
    fs.writeFileSync(info.outputPath(`bioactive-targets-${width}.json`), JSON.stringify(targets, null, 2));
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('#baseline-form').screenshot({ path: info.outputPath(`bioactive-on-${width}.png`), animations: 'disabled' });
    await toggle.focus();
    await page.keyboard.press('Space');
    await expect(toggle).not.toBeChecked();
    await expect(page.locator('#soil-litter')).toBeDisabled();
    await expect(page.locator('#settings-substrate-section')).toBeHidden();
    await expect(page.locator('#settings-dirty-status')).toBeVisible();
    await page.getByRole('button', { name: 'Environmental Setup', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Switch page', exact: true }).click();
    await page.getByRole('button', { name: 'Bioactive Inventory', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Switch page', exact: true }).click();
    await expect(page.locator('#soil-litter')).toBeDisabled();
    await toggle.check();
    await expect(page.getByLabel('Leaf Litter Layer', { exact: true })).toHaveValue('Unsaved synthetic litter');
    await toggle.uncheck();
    await save(page);
    const savedInventory = { ...inventory, cleanup_crew: { ...inventory.cleanup_crew, springtails: [inventory.cleanup_crew.springtails[0], 'Edited plain entry', 'Appended plain entry'] } };
    expect(await saved(request, oldId)).toMatchObject({ bioactive: false, ...savedInventory, soil: { ...inventory.soil, leaf_litter: 'Unsaved synthetic litter' } });
    await openInventory(page, oldId, 'settings-plant-inventory-section');
    await expect(toggle).not.toBeChecked();
    await expect(page.locator('#settings-plant-inventory-section')).toBeHidden();
    await expect(toggle).toBeEnabled();
    await expect(page.locator('#cc-springtails')).toHaveValue('Edited plain entry\nAppended plain entry');
    await toggle.check();
    await expect(page.locator('#cc-springtails-retained')).toContainText('Synthetic crew');
    await toggle.uncheck();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator('#baseline-form').screenshot({ path: info.outputPath(`bioactive-off-${width}.png`), animations: 'disabled' });

    const created = await request.post('/api/terrariums', { data: { name: 'EX05 New', occupancy: 'residentless', hasCamera: false, hasSensors: false, theme: 'wetlands' } });
    expect(created.ok()).toBe(true);
    const id = (await created.json()).created;
    expect((await saved(request, id)).bioactive).toBe(false);
    await openInventory(page, id);
    await expect(toggle).not.toBeChecked();
    await toggle.check();
    await page.locator('#settings-substrate-section .settings-section-toggle').click();
    await page.getByLabel('Leaf Litter Layer', { exact: true }).fill('New synthetic inventory');
    await save(page);
    expect((await saved(request, id)).bioactive).toBe(true);

    // A real backup and browser-driven overwrite restore must retain the saved off flag and
    // nested inventory. Change it after export so this proves restoration, not a no-op reload.
    const backup = await request.get('/api/backup/export');
    expect(backup.ok()).toBe(true);
    const archive = await backup.body();
    const changed = await request.post(`/api/baseline?terrarium=${oldId}`, { data: { bioactive: true } });
    expect(changed.ok()).toBe(true);
    await page.getByRole('button', { name: 'Data & Support', exact: true }).click();
    await expect(page.locator('#restore-mode')).toBeVisible();
    await page.locator('#restore-mode').selectOption('overwrite');
    await page.locator('#restore-archive-file').setInputFiles({ name: 'synthetic-ex05.zip', mimeType: 'application/zip', buffer: archive });
    const previewResponse = page.waitForResponse(r => /\/api\/backup\/restore\/jobs\/[^/]+\/preview$/.test(new URL(r.url()).pathname));
    await page.locator('#btn-restore-dry-run').click();
    expect((await previewResponse).ok()).toBe(true);
    const applyResponse = page.waitForResponse(r => /\/api\/backup\/restore\/jobs\/[^/]+\/apply$/.test(new URL(r.url()).pathname));
    await page.locator('#btn-restore-apply').click();
    await page.locator('#system-dialog-confirm').click();
    expect((await applyResponse).ok()).toBe(true);
    await expect(page.locator('#restore-preview-output')).toContainText('Restore applied:');
    await openInventory(page, oldId);
    await expect(toggle).not.toBeChecked();
    expect(await saved(request, oldId)).toMatchObject({ bioactive: false, cleanup_crew: savedInventory.cleanup_crew, plants: inventory.plants });
    const removed = await request.delete(`/api/terrariums/${id}`, { data: { preserveData: true } });
    expect(removed.ok()).toBe(true);
    const recreated = await request.post('/api/terrariums', { data: { name: 'EX05 New' } });
    expect(recreated.ok(), await recreated.text()).toBe(true);
    expect((await recreated.json()).restoredData).toBe(true);
    await openInventory(page, id);
    await expect(toggle).toBeChecked();
    expect((await saved(request, id)).soil.leaf_litter).toBe('New synthetic inventory');
    const malformed = await request.post(`/api/baseline?terrarium=${id}`, { data: { bioactive: 'false' } });
    expect(malformed.status()).toBe(400);
    expect((await saved(request, id)).bioactive).toBe(true);

    await page.getByRole('button', { name: 'Setup & Hardware', exact: true }).click();
    const setup = page.locator('#setup-validation-section');
    await expect(setup.getByRole('button', { name: 'Refresh checks', exact: true })).toBeVisible();
    await expect(setup.locator('.setup-passed-checks').first()).toBeVisible();
    expect(await setup.locator('details').evaluateAll(nodes => nodes.every(node => !node.open))).toBe(true);
    expect(await setup.locator('.setup-check-row.warning, .setup-check-row.error, .setup-check-row.info').evaluateAll(rows => rows.every(row => !row.closest('details')))).toBe(true);
    await setup.locator('.setup-passed-checks > summary').first().focus();
    await page.keyboard.press('Enter');
    await expect(setup.locator('.setup-passed-checks').first()).toHaveAttribute('open', '');
    await setup.getByRole('button', { name: 'Refresh checks', exact: true }).click();
    await expect(setup.locator('.setup-passed-checks').first()).not.toHaveAttribute('open', '');
    // Keep the sticky header out of the tall element capture without modifying the layout.
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath(`setup-checks-${width}.png`), fullPage: true, animations: 'disabled' });
    await page.getByRole('button', { name: 'Data & Support', exact: true }).click();
    await expect(page.locator('#privacy-data-flow-section')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(writes).toHaveLength(2);
    expect(writes.map(r => new URL(r.url()).searchParams.get('terrarium'))).toEqual([oldId, id]);
    expect(errors).toEqual([]);
  });
}
