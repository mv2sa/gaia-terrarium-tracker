const fs = require('fs');
const path = require('path');
const { expect, test, getSmokeNotesDir } = require('./smoke-server-fixture');
const { seedTrendsWorkspace, createSmokePage } = require('./trends-loading-helpers');
const { contextEpoch, validateOccupancyAuthority } = require('../../lib/occupancy-authority');

// Only the isolated smoke workspace is seeded. Mutations use the real public care-profile API.
function seedProfiles() {
  seedTrendsWorkspace();
  const file = path.join(getSmokeNotesDir(), 'smoke-enclosure/enclosure_baseline.json');
  const baseline = JSON.parse(fs.readFileSync(file, 'utf8'));
  baseline.care_profiles = [
    { id: 'shared', species: 'Smoke species', common_name: 'Shared guidance', care_sheet: 'Synthetic shared guidance', source: 'keeper' },
    { id: 'unused', species: 'Smoke species', common_name: 'Unused guidance', care_sheet: 'Synthetic unused guidance', source: 'keeper' }
  ];
  baseline.residents[0].care_profile_id = 'shared';
  baseline.residents[0].name = 'Fern';
  baseline.residents.push({ id: 'retired', name: 'Moss', species: 'Smoke species', active: false, care_profile_id: 'shared' });
  baseline.resident = { ...baseline.residents[0] };
  baseline.care_sheet = 'Synthetic shared guidance';
  baseline.context_epoch = contextEpoch(baseline);
  expect(validateOccupancyAuthority(baseline).valid).toBe(true);
  fs.writeFileSync(file, JSON.stringify(baseline));
}

for (const [name, viewport] of [['desktop', { width: 1440, height: 1000 }], ['mobile', { width: 390, height: 844 }]]) {
  test(`unused care profile deletion and active/retired shared detach on ${name}`, async ({}, info) => {
    seedProfiles();
    const { page, cleanup, consoleErrors } = await createSmokePage(test, info, { viewport });
    const mutations = [];
    page.on('request', request => { if (request.method() === 'DELETE') mutations.push(request); });
    await page.route('**/api/sensors/scan*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ channels: [] }) }));
    const profile = id => page.locator(`.care-profile-card[data-care-profile-id="${id}"]`);
    const dialog = page.getByRole('dialog');
    try {
      await page.goto('/?terrarium=smoke-enclosure&tab=tab-settings&settings=residents-care', { waitUntil: 'networkidle' });
      const toggle = page.locator('#care-sheet-title .settings-section-toggle');
      // The section heading itself is the disclosure trigger in the retained Settings shell.
      const headingToggle = page.locator('#care-sheet-title.settings-section-toggle');
      const trigger = await headingToggle.count() ? headingToggle : toggle;
      if (await trigger.getAttribute('aria-expanded') === 'false') await trigger.click();
      await expect(profile('shared').getByRole('button', { name: 'Detach Shared guidance from Moss' })).toBeVisible();
      await expect(profile('shared')).toContainText('Retired');
      await expect(profile('shared').getByRole('button', { name: /Delete/ })).toHaveCount(0);
      await profile('unused').getByRole('button', { name: 'Delete care profile Unused guidance' }).click();
      await expect(dialog).toContainText('Residents, history, notes and photos are not deleted');
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      expect(mutations).toHaveLength(0);
      const sheet = profile('shared').getByLabel('Care sheet', { exact: true });
      await sheet.fill('Unsaved synthetic draft');
      await profile('unused').getByRole('button', { name: /Delete care profile/ }).click();
      await expect(profile('unused')).toContainText('Save your care and setup edits');
      expect(mutations).toHaveLength(0);
      await sheet.fill('Synthetic shared guidance');
      const metrics = await profile('shared').evaluate(card => ({
        overflow: document.documentElement.scrollWidth > innerWidth,
        heights: [...card.querySelectorAll('[data-care-profile-action]')].map(button => button.getBoundingClientRect().height),
        labelled: [...card.querySelectorAll('[data-care-profile-field]')].every(field => field.labels.length > 0)
      }));
      expect(metrics).toMatchObject({ overflow: false, labelled: true });
      expect(metrics.heights.every(height => height >= 44)).toBe(true);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: info.outputPath(`care-profile-${name}.png`), fullPage: true, animations: 'disabled' });
      for (const resident of ['Moss', 'Fern']) {
        await profile('shared').getByRole('button', { name: `Detach Shared guidance from ${resident}` }).click();
        await expect(dialog).toContainText('every other resident’s assignment are kept');
        const response = page.waitForResponse(r => r.request().method() === 'DELETE');
        await dialog.getByRole('button', { name: 'Detach profile', exact: true }).click();
        expect((await response).ok()).toBe(true);
        await expect(profile('shared').getByRole('button', { name: `Detach Shared guidance from ${resident}` })).toHaveCount(0);
        await expect(profile('shared').locator('h4')).toBeFocused();
        if (resident === 'Moss') await expect(profile('shared').getByRole('button', { name: /Delete/ })).toHaveCount(0);
      }
      await expect(profile('shared').getByRole('button', { name: /Delete care profile/ })).toBeVisible();
      await expect(page.locator('[data-resident-field="care_profile_id"]')).toHaveValue('');
      // The real delete commits, but its first canonical read is unavailable. Recovery must
      // allow a new draft to be kept or explicitly discarded without repeating DELETE.
      let failNextBaseline = true;
      await page.route('**/api/baseline?*', route => {
        if (failNextBaseline && route.request().method() === 'GET') {
          failNextBaseline = false;
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ outcome: 'unavailable', data: null }) });
        }
        return route.continue();
      });
      async function deleteProfile(id) {
        await profile(id).getByRole('button', { name: /Delete care profile/ }).click();
        await dialog.getByRole('button', { name: 'Delete care profile', exact: true }).click();
      }
      await deleteProfile('shared');
      await expect(profile('shared')).toContainText('change was saved, but profiles could not be reloaded');
      await expect(page.locator('#btn-save-baseline')).toBeDisabled();
      const add = page.locator('#btn-add-care-profile');
      const reload = profile('shared').getByRole('button', { name: 'Reload saved profiles' });
      await expect(add).toBeDisabled();
      await add.dispatchEvent('click');
      await expect(page.locator('.care-profile-card')).toHaveCount(2);
      await expect(reload).toBeVisible();
      const recoveryDraft = profile('unused').getByLabel('Care sheet', { exact: true });
      await recoveryDraft.fill('Unsaved recovery draft');
      await reload.click();
      await expect(dialog).toContainText('unsaved care and setup changes');
      await dialog.getByRole('button', { name: 'Keep editing' }).click();
      await expect(recoveryDraft).toHaveValue('Unsaved recovery draft');
      await expect(add).toBeDisabled();
      expect(mutations).toHaveLength(3);
      await reload.click();
      await dialog.getByRole('button', { name: 'Discard changes and reload' }).click();
      await expect(recoveryDraft).toHaveValue('Synthetic unused guidance');
      await expect(page.locator('#btn-save-baseline')).toBeEnabled();
      await expect(profile('shared')).toHaveCount(0);
      await expect(add).toBeEnabled();
      await expect(add).toBeFocused();
      await deleteProfile('unused');
      await expect(profile('unused')).toHaveCount(0);
      await expect(add).toBeFocused();
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.locator('.care-profile-card')).toHaveCount(0);
      const optionValues = await page.locator('[data-resident-field="care_profile_id"] option').evaluateAll(options => options.map(option => option.value));
      expect(optionValues).toEqual(['']);
      expect(mutations).toHaveLength(4);
      for (const request of mutations) {
        expect(new URL(request.url()).searchParams.get('terrarium')).toBe('smoke-enclosure');
        expect(request.postDataJSON()).toMatchObject({ confirmed: true, context_epoch: expect.stringMatching(/^[a-f0-9]{64}$/) });
        expect(new URL(request.url()).pathname).not.toContain('/profile');
      }
      expect(consoleErrors).toEqual([]);
    } finally { await cleanup(); }
  });
}
