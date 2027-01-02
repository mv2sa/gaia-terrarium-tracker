const fs = require('node:fs');
const path = require('node:path');
const { test, expect, getSmokeNotesDir } = require('./smoke-server-fixture');
const { seedTrendsWorkspace } = require('./trends-loading-helpers');
const { contextEpoch, createOccupancyAuthority } = require('../../lib/occupancy-authority');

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

async function editInferredGuidance(page, request, link) {
  seedTrendsWorkspace();
  const original = JSON.parse(fs.readFileSync(getOldFile(), 'utf8'));
  delete original.care_profiles;
  if (link) original.residents[0].care_profile_id = link;
  else delete original.residents[0].care_profile_id;
  original.care_sheet = 'Old guidance';
  original.environment_targets = { temperature_day: { min_c: '20.38', max_c: '28.71' } };
  original.context_epoch = contextEpoch(original);
  fs.writeFileSync(getOldFile(), JSON.stringify(original));
  await page.route('**/api/sensors/**', route => route.fulfill({ json: { probes: [], channels: [] } }));
  const settings = `/?terrarium=${oldId}&tab=tab-settings&settings=`;
  await page.goto(`${settings}residents-care&section=settings-care-profiles-section`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#btn-save-baseline')).toBeEnabled();
  const sheet = page.locator('[data-care-profile-field="care_sheet"]');
  await expect(sheet).toHaveValue('Old guidance');
  const expectedId = link || 'primary-care';
  await expect(page.locator('[data-resident-field="care_profile_id"]')).toHaveValue(expectedId);
  const edited = '    Edited guidance\n\nSecond line  \n';
  await sheet.fill(edited);
  const submitted = page.waitForRequest(r => r.url().includes('/api/baseline?') && r.method() === 'POST');
  await save(page);
  const patch = (await submitted).postDataJSON();
  expect(patch.care_profiles).toMatchObject([{ id: expectedId, care_sheet: edited }]);
  if (!link) expect(patch.residents).toEqual([{ id: original.primary_resident_id, active: true, care_profile_id: expectedId }]);
  const updated = await saved(request, oldId);
  expect(updated.residents[0].care_profile_id).toBe(expectedId);
  expect(updated.care_profiles).toMatchObject([{ id: expectedId, species: original.residents[0].species, care_sheet: edited }]);
  expect(updated.care_sheet).toBe(edited);
  const markdown = () => fs.readFileSync(path.join(getSmokeNotesDir(), oldId, 'enclosure_baseline.txt'), 'utf8');
  expect(markdown()).toContain(`<untrusted_care_sheet>\n${edited.trim()}\n</untrusted_care_sheet>`);
  expect(markdown()).not.toContain('Old guidance');
  await page.goto(`${settings}environmental-setup&section=settings-environment-targets`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#btn-save-baseline')).toBeEnabled();
  await expect(page.locator('#target-temp-day-max')).toHaveValue('28.7');
  await page.locator('#target-temp-day-min').fill('21');
  await save(page);
  const fresh = await saved(request, oldId);
  expect(fresh.environment_targets.temperature_day).toMatchObject({ min_c: 21, max_c: 28.71 });
  expect(fresh.care_profiles).toEqual(updated.care_profiles);
  expect(fresh.care_sheet).toBe(edited);
  expect(markdown()).toContain(edited.trim());
  expect(markdown()).not.toContain('Old guidance');
}

test('first edit of inferred care guidance and a migrated numeric target survives a fresh read', async ({ page, request }) => {
  await editInferredGuidance(page, request, 'primary-care');
});

test('first edit of inferred care guidance without a saved link updates the rendered sheet', async ({ page, request }) => {
  await editInferredGuidance(page, request);
});

test('first edit of inferred care guidance retains a custom historical profile ID', async ({ page, request }) => {
  await editInferredGuidance(page, request, 'custom-keeper-42');
});

test('assigning the unchanged inferred profile to a second resident saves both links and the original sheet', async ({ page, request }) => {
  seedTrendsWorkspace();
  const baseline = JSON.parse(fs.readFileSync(getOldFile(), 'utf8'));
  delete baseline.care_profiles;
  const primary = baseline.residents[0];
  delete primary.care_profile_id;
  baseline.care_sheet = '    Original guidance  \r\n\r\nKeep both lines.\r\n';
  baseline.residents.push({ id: 'second', name: 'Second', species: primary.species, active: true, care_profile_id: '' });
  baseline.periods.push({ resident_id: 'second', start_at: '2021-01-01T00:00:00.000Z', end_at: null });
  const original = createOccupancyAuthority({ baseline, installationTimezone: 'Etc/UTC' });
  fs.writeFileSync(getOldFile(), JSON.stringify(original));
  await page.route('**/api/sensors/**', route => route.fulfill({ json: { probes: [], channels: [] } }));
  await page.goto(`/?terrarium=${oldId}&tab=tab-settings&settings=residents-care`, { waitUntil: 'domcontentloaded' });
  const select = page.locator('[data-resident-id="second"] [data-resident-field="care_profile_id"]');
  await expect(select).toHaveValue('');
  await select.selectOption('primary-care');
  const sent = page.waitForRequest(r => r.url().includes('/api/baseline?') && r.method() === 'POST');
  await save(page);
  const expected = [{ id: 'primary-care', species: primary.species, care_sheet: original.care_sheet, source: 'keeper' }];
  expect((await sent).postDataJSON().care_profiles).toMatchObject(expected);
  for (const doc of [JSON.parse(fs.readFileSync(getOldFile(), 'utf8')), await saved(request, oldId)]) {
    expect(doc.care_profiles).toMatchObject(expected);
    expect(doc.care_sheet).toBe(original.care_sheet);
    expect(doc.residents.map(row => [row.id, row.care_profile_id])).toEqual([[primary.id, 'primary-care'], ['second', 'primary-care']]);
    expect(doc.periods).toEqual(original.periods);
  }
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(select).toHaveValue('primary-care');
  await expect(page.locator('[data-care-profile-field="care_sheet"]')).toHaveValue(original.care_sheet.replaceAll('\r\n', '\n'));
});

test('a first care card cannot activate another resident’s historical link on save or reload', async ({ page, request }) => {
  seedTrendsWorkspace();
  const baseline = JSON.parse(fs.readFileSync(getOldFile(), 'utf8'));
  delete baseline.care_profiles;
  const [primary] = baseline.residents;
  delete primary.care_profile_id;
  baseline.care_sheet = 'Original primary instructions';
  const second = { id: 'second', name: 'Second', species: 'Other species', active: true, care_profile_id: 'primary-care' };
  baseline.residents.unshift(second);
  baseline.periods.push({ resident_id: second.id, start_at: '2021-01-01T00:00:00.000Z', end_at: null });
  const original = createOccupancyAuthority({ baseline, installationTimezone: 'Etc/UTC' });
  fs.writeFileSync(getOldFile(), JSON.stringify(original));
  await page.route('**/api/sensors/**', route => route.fulfill({ json: { probes: [], channels: [] } }));
  await page.goto(`/?terrarium=${oldId}&tab=tab-settings&settings=residents-care&section=settings-care-profiles-section`, { waitUntil: 'domcontentloaded' });
  const picker = id => page.locator(`[data-resident-id="${id}"] [data-resident-field="care_profile_id"]`);
  const field = page.locator('[data-care-profile-field="care_sheet"]');
  await expect(field).toHaveValue(baseline.care_sheet);
  const link = await picker(primary.id).inputValue();
  expect(link).toBeTruthy();
  expect(link).not.toBe(second.care_profile_id);
  const text = 'Only for the primary';
  await field.fill(text);
  await save(page);
  for (const doc of [JSON.parse(fs.readFileSync(getOldFile(), 'utf8')), await saved(request, oldId)]) {
    expect(doc.care_profiles).toMatchObject([{ id: link, species: primary.species, care_sheet: text }]);
    expect(doc.residents[0]).toEqual(original.residents[0]);
    expect(doc.residents[1].care_profile_id).toBe(link);
    expect(doc.care_sheet).toBe(text);
  }
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(field).toHaveValue(text);
  await expect(picker(primary.id)).toHaveValue(link);
  await expect(picker(second.id)).toHaveValue(second.care_profile_id);
  await expect(picker(second.id).locator('option:checked')).toHaveText('Saved profile unavailable');
});

test('a health-note edit submits only that override and preserves the others on disk and reload', async ({ page, request }) => {
  seedTrendsWorkspace();
  const original = JSON.parse(fs.readFileSync(getOldFile(), 'utf8'));
  const overrides = { diet: ['Supplement'], health_notes: 'Before', handling_notes: '  Gentle  ',
    temperament_notes: 'Shy', future: { untouched: true } };
  original.residents[0].care_overrides = overrides;
  original.context_epoch = contextEpoch(original);
  fs.writeFileSync(getOldFile(), JSON.stringify(original));
  await page.route('**/api/sensors/**', route => route.fulfill({ json: { probes: [], channels: [] } }));
  await page.goto(`/?terrarium=${oldId}&tab=tab-settings&settings=residents-care`, { waitUntil: 'domcontentloaded' });
  const notes = page.locator('[data-resident-field="override_health_notes"]');
  await expect(notes).toHaveValue('Before');
  await notes.fill('Updated');
  const sent = page.waitForRequest(r => r.url().includes('/api/baseline?') && r.method() === 'POST');
  await save(page);
  expect((await sent).postDataJSON().residents[0].care_overrides).toEqual({ health_notes: 'Updated' });
  const expected = { ...overrides, health_notes: 'Updated' };
  expect(JSON.parse(fs.readFileSync(getOldFile(), 'utf8')).residents[0].care_overrides).toEqual(expected);
  expect((await saved(request, oldId)).resident.care_overrides).toEqual(expected);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(notes).toHaveValue('Updated');
  await expect(page.locator('[data-resident-field="override_diet"]')).toHaveValue('Supplement');
});

test('a roster failure announces once on the exposed status and Retry restores the count', async ({ page }) => {
  seedTrendsWorkspace();
  await page.route('**/api/baseline?*', route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await page.goto(`/?terrarium=${oldId}&tab=tab-settings&settings=residents-care`);
  const roster = page.locator('#resident-roster');
  const status = page.locator('#resident-roster-status');
  const retry = roster.getByRole('button', { name: 'Retry' });
  await expect(retry).toBeVisible();
  await expect(page.locator('#baseline-load-status')).toBeHidden();
  await expect(roster).not.toHaveAttribute('aria-live', /.+/);
  await expect(status).toHaveRole('status');
  await expect(status).toContainText('Baseline settings unavailable');
  await expect(status.locator('.visually-hidden')).toBeVisible();
  await expect(status).toMatchAriaSnapshot(`- status: /Baseline settings unavailable/`);
  await retry.press('Enter');
  await expect(status).toHaveText('1/5 active residents configured.');
  await expect(status).not.toHaveClass(/visually-hidden/);
  await expect(status.locator('.visually-hidden')).toHaveCount(0);
  await expect(roster.locator('.error-state')).toHaveCount(0);
});

test('a server target refusal owns the announcement until a corrected save', async ({ page, request }) => {
  seedTrendsWorkspace();
  const before = fs.readFileSync(getOldFile());
  await page.goto(`/?terrarium=${oldId}&tab=tab-settings&settings=environmental-setup&section=settings-environment-targets`);
  const minimum = page.locator('#target-temp-day-min');
  await minimum.fill('31');
  await page.locator('#target-temp-day-max').fill('28');
  await page.locator('#settings-subpage-chip-bioactive-inventory').click();
  const rejected = page.waitForResponse(r => r.url().includes('/api/baseline?') && r.request().method() === 'POST');
  await page.locator('#btn-save-baseline').click();
  const response = await rejected;
  expect(response.status()).toBe(400);
  const { error, code } = await response.json();
  expect(code).toBe('BASELINE_TARGET_INVALID');
  await expect(minimum).toBeFocused();
  await expect(minimum).toHaveValue('31');
  await expect(page.locator('#baseline-validation-error')).toHaveText(error);
  await expect(page.locator('.toast.error').filter({ hasText: error })).toHaveAttribute('aria-hidden', 'true');
  expect(fs.readFileSync(getOldFile())).toEqual(before);
  await minimum.fill('22');
  await save(page);
  await expect(page.locator('#baseline-validation-error')).toBeEmpty();
  const fresh = await saved(request, oldId);
  expect(fresh.environment_targets.temperature_day).toMatchObject({ min_c: 22, max_c: 28 });
  expect(fresh.enclosure).toEqual(JSON.parse(before).enclosure);
});

test('delayed Settings receipt protects submitted dimensions and unlocks the next draft', async ({ page, request }) => {
  seedTrendsWorkspace();
  await page.goto(`/?terrarium=${oldId}&tab=tab-settings&settings=environmental-setup&section=settings-hardware-section`, { waitUntil: 'networkidle' });
  const dimensions = page.locator('#enc-dim');
  const button = page.locator('#btn-save-baseline');
  await expect(button).toBeEnabled();
  await dimensions.fill('Before');
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  await page.route('**/api/baseline?*', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    await hold;
    await route.fulfill({ response });
  });
  await button.click();
  try {
    await expect.poll(async () => (await saved(request, oldId)).enclosure.dimensions).toBe('Before');
    await dimensions.focus();
    await page.keyboard.type('Newer edit');
    await page.keyboard.insertText('Pasted edit');
    await expect(dimensions).not.toBeFocused();
    await expect(dimensions).toHaveValue('Before');
    await expect(page.locator('#settings-dirty-status')).toContainText('Updating enclosure settings');
    await expect(page.locator('#settings-subpage-chip-setup-hardware')).toBeEnabled();
    await page.locator('.tab-btn[data-tab="tab-overview"]').click();
    await expect(page.locator('#toast-container')).toContainText('Wait for the enclosure settings update');
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    await expect(page.locator('.tab-btn[data-tab="tab-settings"]')).toHaveAttribute('aria-current', 'page');
  } finally { release(); }
  await expect(button).toBeEnabled();
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  await dimensions.fill('Second draft');
  await expect(page.locator('#settings-dirty-status')).toBeVisible();
  await save(page);
  expect((await saved(request, oldId)).enclosure.dimensions).toBe('Second draft');
  await page.route('**/api/baseline?*', route => route.fulfill({ status: 400, json: {
    code: 'BASELINE_TARGET_INVALID', field: 'environment_targets.temperature_day.min_c', error: 'Check the minimum.'
  } }));
  await dimensions.fill('Keep on refusal');
  await button.click();
  await expect(page.locator('#target-temp-day-min')).toBeFocused();
  await expect(page.locator('#baseline-validation-error')).toHaveText('Check the minimum.');
  await expect(page.locator('.toast.error').filter({ hasText: 'Check the minimum.' })).toHaveAttribute('aria-hidden', 'true');
  await expect(dimensions).toHaveValue('Keep on refusal');
  await expect(page.locator('#settings-dirty-status')).toContainText('Unsaved changes');
});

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
    await expect(page.locator('#settings-subpage-environmental-setup-baseline')).toBeVisible();
    await expect(page.getByRole('dialog')).toBeHidden();
    await page.getByRole('button', { name: 'Bioactive Inventory', exact: true }).click();
    await expect(page.locator('#settings-subpage-bioactive-inventory-baseline')).toBeVisible();
    await expect(page.getByRole('dialog')).toBeHidden();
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
    const url = `/api/baseline?terrarium=${oldId}`;
    const read = await request.get(url);
    expect(read.ok()).toBe(true);
    const changed = await request.post(url, { headers: { 'X-Baseline-Revision': read.headers()['x-baseline-revision'] }, data: { bioactive: true } });
    expect(changed.ok()).toBe(true);
    await page.getByRole('button', { name: 'Data & Support', exact: true }).click();
    await expect(page.locator('#restore-mode')).toBeVisible();
    await page.locator('#restore-mode').selectOption('overwrite');
    await page.locator('#restore-archive-file').setInputFiles({ name: 'synthetic-ex05.zip', mimeType: 'application/zip', buffer: archive });
    const previewResponse = page.waitForResponse(r => /\/api\/backup\/restore\/jobs\/[^/]+\/preview$/.test(new URL(r.url()).pathname));
    await page.locator('#btn-restore-dry-run').click();
    expect((await previewResponse).ok()).toBe(true);
    await expect(page.locator('.toast.success').filter({ hasText: 'Restore preview ready' })).toHaveAttribute('aria-hidden', 'true');
    const applyResponse = page.waitForResponse(r => /\/api\/backup\/restore\/jobs\/[^/]+\/apply$/.test(new URL(r.url()).pathname));
    await page.locator('#btn-restore-apply').click();
    await page.locator('#system-dialog-confirm').click();
    expect((await applyResponse).ok()).toBe(true);
    await expect(page.locator('#restore-preview-output')).toContainText('Restore applied:');
    await expect(page.locator('.toast.success').filter({ hasText: 'staged restore was applied' })).toHaveAttribute('aria-hidden', 'true');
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
