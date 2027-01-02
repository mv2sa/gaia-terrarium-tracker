const fs = require('node:fs');
const path = require('node:path');
const { test, expect, getSmokeNotesDir } = require('./smoke-server-fixture');
const { seedDownloadWorkspace } = require('./trends-loading-helpers');
const { holdProfileSave } = require('./helpers/legacy-profile-save');
const { contextEpoch } = require('../../lib/occupancy-authority');

const first = 'smoke-enclosure';
const settings = `/?terrarium=${first}&tab=tab-settings&date=2026-05-01&settings=`;
const environment = settings + 'environmental-setup&section=settings-hardware-section';
const dashboard = settings + 'setup-hardware&section=dashboard-config-section';
const file = id => path.join(getSmokeNotesDir(), id, 'enclosure_baseline.json');
const saved = id => JSON.parse(fs.readFileSync(file(id), 'utf8'));
const tab = (page, name) => page.locator(`.tab-btn[data-tab="tab-${name}"]`);
const chip = (page, id) => page.locator(`#settings-subpage-chip-${id}`);
const go = async (page, url) => page.goto(url, { waitUntil: 'networkidle' });
const unload = page => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
const change = (page, id) => page.locator('#terrarium-switcher').selectOption(id, { force: true });

for (const legacy of [false, true]) {
  test(`Forward waits for the ${legacy ? 'legacy discard' : 'day overwrite'} confirmation and respects Back`, async ({ page }) => {
    const media = { thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' };
    if (legacy) {
      await page.route('**/api/residents/*/media-catalogue*', route => route.fulfill({ json: {
        media: [{ ...media, media_id: 'resident-reference:profile', slot: 'profile' }]
      } }));
      await go(page, settings + 'residents-care');
      await page.locator('.resident-archive').click();
      await page.locator('#lifecycle-archive-reason').selectOption({ index: 1 });
      await page.locator('#resident-lifecycle-modal-submit').click();
      await page.locator('.resident-legacy-profile').click();
    } else {
      await page.route('**/api/caretaker-note?*', route => route.fulfill({ json: { note: 'Earlier entry' } }));
      await page.route('**/api/timeline?*', route => route.fulfill({ json: {
        terrarium_id: first, timezone: 'Etc/UTC', sources: { camera: { status: 'ok' } },
        items: [{ id: 'first', type: 'camera', date: '2026-05-01', time: { localTime: '12:00:00' }, media }]
      } }));
      await go(page, `/?terrarium=${first}&tab=tab-timeline&date=2026-05-01`);
    }
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    const photo = page.locator(`${legacy ? '#legacy-profile-media-list' : '#timeline-list'} .evidence-image-button`).first();
    const writes = [];
    page.on('request', r => { if (!['GET', 'HEAD'].includes(r.method())) writes.push(r.method()); });
    await photo.press('Enter');
    const close = page.locator('#close-lightbox');
    await expect(close).toBeFocused();
    const length = await page.evaluate(() => history.length);
    await page.goBack();
    await expect(photo).toBeFocused();
    if (!legacy) await page.locator('#btn-caretaker-toggle').press('Enter');
    const editor = page.locator(legacy ? '#legacy-profile-story' : '#txt-caretaker-note');
    const trigger = legacy ? editor : page.locator('#btn-save-note');
    await expect(editor).toHaveValue(legacy ? '' : 'Earlier entry');
    await editor.fill('Retained draft');
    const locked = await page.evaluate(() => document.body.style.top);
    for (const backFirst of [true, false]) {
      await trigger.press(legacy ? 'Escape' : 'Enter');
      const confirm = page.locator('#system-dialog-confirm');
      await expect(confirm).toBeFocused();
      await page.goForward();
      await expect(confirm).toBeFocused();
      await expect(close).toBeHidden();
      await page.keyboard.press('Tab');
      await expect(page.locator('#system-dialog-cancel')).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(confirm).toBeFocused();
      if (backFirst) {
        await page.goBack();
        await expect(confirm).toBeFocused();
        await page.keyboard.press('Escape');
      } else {
        await page.keyboard.press('Escape');
        await expect(close).toBeFocused();
        await expect(page.locator('#lightbox-img')).toHaveAttribute('src', media.original_url);
        await page.keyboard.press('Escape');
        await expect.poll(() => page.evaluate(() => history.state?.lightboxOpen)).toBeFalsy();
      }
      await expect(close).toBeHidden();
      await expect(trigger).toBeFocused();
      await expect(editor).toHaveValue('Retained draft');
      await expect(page.locator('body')).toHaveCSS('top', locked);
      expect(await page.evaluate(() => history.length)).toBe(length);
      expect(writes).toEqual([]);
    }
  });
}

test('legacy export announces each result once and keeps the unsaved draft', async ({ page, request }) => {
  expect((await request.put('/api/experimental-features', { data: { feature: 'blue_whale', enabled: true } })).ok()).toBe(true);
  await go(page, settings + 'residents-care');
  await page.locator('.resident-archive').click();
  await page.locator('#lifecycle-archive-reason').selectOption({ index: 1 });
  await page.locator('#resident-lifecycle-modal-submit').click();
  await page.locator('.resident-legacy-profile').click();
  const story = page.locator('#legacy-profile-story');
  const create = page.locator('#btn-create-protected-export');
  const local = page.locator('#legacy-profile-export-status');
  const posts = [];
  await page.route('**/api/backup/export/jobs/protected-resident-profile*', route => {
    posts.push(route.request().postDataJSON());
    return route.fulfill({ status: 503, json: { error: 'Synthetic queue unavailable' } });
  });
  const oneOwner = async text => {
    await expect(local).toContainText(text);
    await expect(page.locator('.toast.error').filter({ hasText: text })).toBeVisible();
    const owners = page.locator('[role="status"]:visible, [role="alert"]:visible, [aria-live="polite"]:visible, [aria-live="assertive"]:visible');
    expect.soft(await owners.filter({ hasText: text }).count()).toBe(1);
  };
  await story.fill('Keep this draft');
  await create.click();
  await oneOwner('Save your legacy profile before creating a protected export.');
  await expect(story).toHaveValue('Keep this draft');
  expect(posts).toEqual([]);
  await page.locator('#btn-save-legacy-profile').click();
  await expect(page.locator('#legacy-profile-save-state')).toHaveText('Saved.');
  await expect(page.locator('.toast.success').filter({ hasText: 'Legacy profile saved.' })).toBeVisible();
  expect.soft(await page.locator('.toast[role]').filter({ hasText: 'Legacy profile saved.' }).count()).toBe(0);
  await create.click();
  await page.locator('#protected-export-acknowledge').check();
  await page.locator('#system-dialog-confirm').click();
  await oneOwner('Synthetic queue unavailable');
  await expect(create).toBeEnabled();
  expect(posts).toHaveLength(1);
});

test('Owner can retry missing configuration from care while the browser clock stays usable', async ({ page }) => {
  let failed = true;
  await page.route('**/api/config?*', route => failed ? route.fulfill({ status: 503, json: {} }) : route.continue());
  await go(page, environment);
  await expect(page.locator('#clock-format')).toBeEnabled();
  await expect(page.locator('#enc-door')).toBeHidden();
  failed = false;
  await page.locator('#baseline-load-status button').click();
  await expect(page.locator('#enc-door')).toBeVisible();
  await expect(page.locator('#btn-save-baseline')).toBeEnabled();
  await chip(page, 'data-support').click();
  await expect(page.locator('#settings-subpage-data-support #passkeys-section')).toHaveCount(1);
});

test('late branding acknowledgement cannot lock or repaint the next enclosure or a newer return draft', async ({ page }) => {
  await go(page, dashboard);
  const name = page.locator('#terrarium-display-name');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(`**/api/terrariums/${first}`, async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await gate;
    await route.fulfill({ response });
  });
  await name.fill('Submitted');
  const pending = page.waitForRequest(`**/api/terrariums/${first}`);
  await page.locator('#terrarium-branding-form button[type=submit]').click();
  await pending;
  await change(page, 'second');
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await expect(name).toHaveValue('Second');
  await expect(name).toBeEnabled();
  await name.fill('Second edit');
  await change(page, first);
  await page.locator('#system-dialog-confirm').click();
  await expect(page).toHaveURL(/terrarium=smoke-enclosure/);
  await name.fill('Return draft');
  const receipt = page.waitForResponse(`**/api/terrariums/${first}`);
  release();
  await receipt;
  await page.waitForLoadState('networkidle');
  await expect(name).toHaveValue('Return draft');
  await expect(page.locator('#settings-dirty-status')).toContainText('Dashboard Configuration');
});

test('Demo failures keep private drafts; trusted selection wins on Back and exit rebinds the only real enclosure', async ({ page }) => {
  const demo = 'synthetic-sandbox';
  let provision = 0, active = false;
  await page.route('**/api/auth/status*', route => route.fulfill({ json: { enabled: true, authenticated: true, user: { role: 'owner', id: 'synthetic' } } }));
  await page.route('**/api/demo/status', route => route.fulfill({ json: { provisioned: active, terrariumId: active ? demo : null, generation: active ? 'synthetic-one' : null } }));
  await go(page, environment);
  await page.route('**/api/demo/provision', route => {
    if (++provision === 1) return route.fulfill({ status: 401, json: { code: 'DEMO_AUTH_REQUIRED', error: 'Unavailable' } });
    active = true;
    return route.fulfill({ json: { terrariumId: demo, generation: 'synthetic-one' } });
  });
  await page.route('**/api/demo', route => { active = false; return route.fulfill({ json: { deleted: true } }); });
  await page.route('**/api/terrariums', route => route.fulfill({ json: active
    ? { scope: 'demo', default_terrarium: demo, terrariums: [{ id: demo, name: 'Synthetic Demo' }] }
    : { default_terrarium: first, terrariums: [{ id: first, name: 'Smoke Enclosure' }] } }));
  await page.route(`**/api/baseline?terrarium=${demo}`, route => route.fulfill({ json: saved('second') }));
  await page.route(`**/api/config?terrarium=${demo}`, route => route.fulfill({ json: { temperatureUnit: 'c' } }));
  await page.route(`**/api/timelapse/render-status?terrarium=${demo}`, route => route.fulfill({ json: { status: 'idle' } }));
  const launch = () => page.locator('#btn-start-demo-mode').dispatchEvent('click');
  const door = page.locator('#enc-door');
  await door.fill('Real draft');
  await launch();
  await expect(page.locator('#system-dialog-modal')).toBeVisible();
  await page.locator('#system-dialog-cancel').click();
  expect(provision).toBe(0);
  await launch();
  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#onboarding-error')).toHaveText('Unavailable');
  await expect(door).toHaveValue('Real draft');
  expect(await unload(page)).toBe(true);
  await launch();
  await page.locator('#system-dialog-confirm').click();
  await expect(page).toHaveURL(/terrarium=synthetic-sandbox/);
  await expect(door).toHaveValue('Side');
  await page.goBack();
  await expect(page).toHaveURL(/terrarium=synthetic-sandbox/);
  await expect(door).toHaveValue('Side');
  await page.locator('#btn-exit-demo-mode').click();
  await expect(page).toHaveURL(/terrarium=smoke-enclosure/);
  await expect(door).toHaveValue('front');
  await expect(page.locator('#btn-save-baseline')).toBeEnabled();
});

test('Escape, refreshed profile versions, late typing and authorization loss protect the right story', async ({ page, request }) => {
  await go(page, settings + 'residents-care');
  await page.locator('.resident-archive').click();
  await page.locator('#lifecycle-archive-reason').selectOption({ index: 1 });
  await page.locator('#resident-lifecycle-modal-submit').click();
  await page.locator('.resident-legacy-profile').click();
  const story = page.locator('#legacy-profile-story');
  const save = page.locator('#btn-save-legacy-profile');
  await story.fill('Draft');
  await story.press('Escape');
  await expect(page.locator('#system-dialog-modal')).toBeVisible();
  await page.locator('#system-dialog-cancel').click();
  const epoch = saved(first).context_epoch;
  const sibling = fs.readFileSync(file('second'));
  const other = await request.post(`/api/baseline?terrarium=${first}`, { headers: { 'X-Baseline-Revision': epoch }, data: { enclosure: { door: 'Other' } } });
  expect(other.ok()).toBe(true);
  const current = saved(first);
  expect(current.context_epoch).not.toBe(epoch);
  const profile = `/api/residents/${current.residents[0].id}/profile?terrarium=${first}`;
  const writes = await holdProfileSave(page, profile, epoch, current.context_epoch);
  await save.click();
  await expect(page.locator('#legacy-profile-conflict')).toBeVisible();
  // Loading hides the whole editor while the old draft is still in the DOM.
  const refreshed = page.waitForResponse(r => r.request().method() === 'GET' && r.url().endsWith(profile));
  await page.locator('#btn-legacy-profile-refresh').click();
  expect((await refreshed).ok()).toBe(true);
  await expect(story).toBeVisible();
  await expect(page.locator('#legacy-profile-conflict')).toBeHidden();
  await expect(story).toHaveValue('Draft');
  await writes.saveWithReplyHeld(save, () => story.fill('Late edit'));
  await expect(save).toBeEnabled();
  await expect(story).toHaveValue('Late edit');
  await expect(page.locator('#legacy-profile-save-state')).toContainText('Unsaved');
  await story.fill('Draft');
  await expect(page.locator('#legacy-profile-save-state')).not.toContainText('Unsaved');
  writes.denyNextSave();
  await story.fill('Private');
  await save.click();
  await expect(page.locator('#legacy-profile-modal')).toBeHidden();
  await expect(story).toHaveValue('');
  await writes.expectPersisted(request);
  expect(saved(first)).toEqual(current);
  expect(fs.readFileSync(file('second'))).toEqual(sibling);
});

test.beforeEach(async ({ page }) => {
  seedDownloadWorkspace();
  const second = saved(first);
  second.enclosure.door = 'Side';
  second.context_epoch = contextEpoch(second);
  fs.writeFileSync(file('second'), JSON.stringify(second));
  fs.writeFileSync(path.join(getSmokeNotesDir(), 'second', 'config.json'), '{"temperatureUnit":"c"}');
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  await page.route('**/api/sensors/**', route => route.fulfill({ json: { probes: [], channels: [] } }));
  await page.addInitScript(() => Object.defineProperty(window, 'Notification', { value: undefined }));
  await page.setViewportSize({ width: 390, height: 844 });
});

test('retap and date history keep drafts; a confirmed exit restores disk and tracks the next edit', async ({ page }) => {
  let reads = 0;
  page.on('request', r => { if (r.url().includes('/api/baseline?') && r.method() === 'GET') reads++; });
  await go(page, environment);
  const start = reads;
  const door = page.locator('#enc-door');
  await tab(page, 'settings').dblclick();
  await tab(page, 'settings').press('Enter');
  await door.fill('Discard this');
  await tab(page, 'settings').click();
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  expect(reads).toBe(start);
  await page.locator('#date-select').fill('2026-05-02');
  await expect(page).toHaveURL(/date=2026-05-02/);
  await page.goBack();
  await expect(page.locator('#date-select')).toHaveValue('2026-05-01');
  await expect(door).toHaveValue('Discard this');
  expect(await unload(page)).toBe(true);
  await tab(page, 'timeline').click();
  await page.locator('#system-dialog-cancel').click();
  await expect(door).toHaveValue('Discard this');
  await tab(page, 'timeline').click();
  await page.locator('#system-dialog-confirm').click();
  await tab(page, 'settings').click();
  await expect(door).toHaveValue('front');
  await page.locator('#enc-dim').fill('New size');
  expect(await unload(page)).toBe(true);
  await page.locator('#btn-save-baseline').click();
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(saved(first).enclosure).toMatchObject({ door: 'front', dimensions: 'New size' });
  expect(await unload(page)).toBe(false);
});

test('the shared save names only changed sections and leaves an independent dashboard draft', async ({ page }) => {
  await go(page, dashboard);
  await page.locator('#terrarium-display-name').fill('Local only');
  await chip(page, 'environmental-setup').click();
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await page.locator('#enc-door').fill('Side');
  await page.evaluate(() => {
    window.notifications = 0;
    new MutationObserver(() => window.notifications++).observe(document.querySelector('#settings-dirty-status'), { childList: true });
  });
  await page.locator('#enc-door').pressSequentially(' entrance');
  expect(await page.evaluate(() => window.notifications)).toBe(0);
  await chip(page, 'bioactive-inventory').click();
  await page.locator('#settings-substrate-section .settings-section-toggle').click();
  await page.locator('#soil-litter').fill('Oak');
  const actions = page.locator('#baseline-save-actions');
  await expect(actions).toContainText('Environmental Setup, Bioactive Inventory');
  await expect(actions).not.toContainText('Dashboard');
  await actions.getByRole('button', { name: 'Save changes to Smoke Enclosure' }).click();
  await expect(page.locator('#settings-dirty-status')).toHaveText(/^Unsaved changes in Dashboard Configuration\./);
  expect(saved(first).enclosure.door).toBe('Side entrance');
  expect(saved(first).soil.leaf_litter).toBe('Oak');
  await expect(page.locator('#terrarium-display-name')).toHaveValue('Local only');
  await expect(actions).not.toContainText('Inventory');
});

test('normalizing a bad history date still completes the current tab move', async ({ page }) => {
  await go(page, environment);
  await page.evaluate(() => {
    history.pushState({}, '', '/?tab=tab-timeline&date=bad&terrarium=smoke-enclosure');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.locator('#tab-timeline')).toHaveClass(/active/);
  await expect(page).toHaveURL(/date=2026-05-01/);
});

test('history consent belongs to the destination that opened the prompt', async ({ page }) => {
  await go(page, `/?terrarium=${first}&tab=tab-timeline&date=2026-05-01`);
  await tab(page, 'settings').click();
  await chip(page, 'environmental-setup').click();
  const door = page.locator('#enc-door');
  await door.fill('Review this');
  await page.goBack();
  await expect(page.locator('#system-dialog-modal')).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL(/tab=tab-settings/);
  await page.locator('#system-dialog-confirm').click();
  await expect(door).toHaveValue('Review this');
  expect(await unload(page)).toBe(true);
  await tab(page, 'timeline').click();
  await expect(page.locator('#system-dialog-modal')).toContainText('Environmental Setup');
});

test('a display unit change leaves a pending inventory-only save scoped to inventory', async ({ page }) => {
  const data = saved(first);
  data.environment_targets.temperature_day = { min_c: 23, max_c: 28 };
  data.context_epoch = contextEpoch(data);
  fs.writeFileSync(file(first), JSON.stringify(data));
  await go(page, dashboard);
  await chip(page, 'bioactive-inventory').click();
  await page.locator('#settings-substrate-section .settings-section-toggle').click();
  await page.locator('#soil-litter').fill('Oak');
  await chip(page, 'setup-hardware').click();
  await page.locator('#temperature-unit').selectOption('f');
  const settled = page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/api/config?'));
  await page.locator('#config-form [type=submit]').click();
  expect((await settled).ok()).toBe(true);
  await chip(page, 'bioactive-inventory').click();
  await expect(page.locator('#baseline-save-summary')).toHaveText('Changes: Bioactive Inventory');
  const sent = page.waitForRequest(r => r.method() === 'POST' && r.url().includes('/api/baseline?'));
  await page.locator('#btn-save-baseline').click();
  expect((await sent).postDataJSON()).toEqual({ soil: { leaf_litter: 'Oak' } });
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(saved(first).environment_targets.temperature_day).toEqual(data.environment_targets.temperature_day);
});

test('a replaced timer with identical visible values is named before Save and gets a new ID', async ({ page }) => {
  const data = saved(first);
  data.schedules.main_lights = [{ id: 'old-day', start_time: '08:00', end_time: '15:00', max_intensity_pct: 80, label: 'Day' }];
  data.context_epoch = contextEpoch(data);
  fs.writeFileSync(file(first), JSON.stringify(data));
  await go(page, settings + 'bioactive-inventory&section=settings-substrate-section');
  await page.locator('#soil-litter').fill('Oak');
  await chip(page, 'environmental-setup').click();
  await page.locator('#settings-lighting-section .settings-section-toggle').click();
  const table = page.locator('#table-main-lights');
  await table.locator('tbody .danger').click();
  await page.locator('[data-schedule-add="table-main-lights"]').click();
  for (const [field, value] of [['label', 'Day'], ['start', '08:00'], ['end', '15:00'], ['max-intensity', '80']]) {
    await table.locator(`.input-${field}`).fill(value);
  }
  await expect(page.locator('#baseline-save-summary')).toHaveText('Changes: Environmental Setup, Bioactive Inventory');
  const sent = page.waitForRequest(r => r.method() === 'POST' && r.url().includes('/api/baseline?'));
  await page.locator('#btn-save-baseline').click();
  const patch = (await sent).postDataJSON();
  expect(patch.schedules.main_lights[0].id).not.toBe('old-day');
  expect(patch.soil.leaf_litter).toBe('Oak');
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(saved(first).schedules.main_lights[0].id).toBe(patch.schedules.main_lights[0].id);
});

for (const outcome of ['unavailable', 'ambiguous']) {
  test(`Residents shows a usable ${outcome} retry while the previous enclosure stays hidden`, async ({ page }) => {
    await go(page, settings + 'residents-care');
    await expect(page.locator('#btn-save-baseline')).toBeEnabled();
    let failed = true;
    await page.route('**/api/baseline?terrarium=second', route => failed ? route.fulfill({ status: 503, json: {
      outcome, data: null, code: `RESIDENT_CONTEXT_${outcome.toUpperCase()}`
    } }) : route.fallback());
    await change(page, 'second');
    const roster = page.locator('#resident-roster');
    const retry = roster.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    await expect(roster).not.toContainText('No active residents');
    await expect(page.locator('#settings-care-profiles-section')).toBeHidden();
    await expect(page.locator('#btn-add-resident')).toBeDisabled();
    await expect(page.locator('#btn-save-baseline')).toBeHidden();
    await chip(page, 'environmental-setup').click();
    await expect(roster).toBeHidden();
    await expect(page.locator('#enc-door')).toBeHidden();
    await expect(page.locator('#baseline-load-status button')).toBeVisible();
    await chip(page, 'residents-care').click();
    failed = false;
    await retry.press('Enter');
    await expect(page.locator('#btn-save-baseline')).toBeEnabled();
    await expect(retry).toHaveCount(0);
    await expect(page.locator('#baseline-form #resident-roster')).toBeVisible();
    await chip(page, 'environmental-setup').click();
    await expect(page.locator('#enc-door')).toHaveValue('Side');
  });
}

test('slow, failed and superseded enclosure reads mask old fields and recover on the active page', async ({ page }) => {
  const original = saved(first);
  original.baskingProbes = [{ terrarium: first, label: 'A only' }];
  original.context_epoch = contextEpoch(original);
  fs.writeFileSync(file(first), JSON.stringify(original));
  await go(page, environment);
  const door = page.locator('#enc-door');
  const probes = page.locator('#basking-probes-draft-value');
  await expect(probes).toHaveValue(/A only/);
  await expect(door).toHaveValue('front');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let attempts = 0;
  await page.route('**/api/baseline?terrarium=second', async route => {
    if (++attempts === 1) await gate;
    else if (attempts === 2) return route.fulfill({ status: 503, json: {} });
    await route.continue();
  });
  await change(page, 'second');
  await expect(page.locator('#baseline-load-status')).toBeVisible();
  await expect(probes).toHaveValue('[]');
  await expect(door).toBeHidden();
  await door.evaluate(el => el.focus());
  await expect(door).not.toBeFocused();
  await change(page, first);
  await expect(door).toBeVisible();
  await door.fill('Keep');
  const stale = page.waitForResponse('**/api/baseline?terrarium=second');
  release();
  await stale;
  await expect(door).toHaveValue('Keep');
  await change(page, 'second');
  await page.locator('#system-dialog-confirm').click();
  const retry = page.locator('#baseline-load-status button');
  await expect(retry).toBeVisible();
  await expect(door).toBeHidden();
  await retry.press('Enter');
  await expect(door).toBeVisible();
  await expect(door).toHaveValue('Side');
  await expect(probes).toHaveValue('[]');
  await expect(page.locator('#btn-save-baseline')).toBeEnabled();
  expect(await unload(page)).toBe(false);
});

test('Keeper can save inventory without the Owner configuration read', async ({ page }) => {
  await page.route('**/api/auth/status*', route => route.fulfill({ json: { enabled: true, authenticated: true, user: { role: 'keeper', id: 'synthetic' } } }));
  await page.route('**/api/demo/status', route => route.fulfill({ json: { provisioned: false } }));
  let reads = 0;
  await page.route('**/api/config?*', route => { reads++; return route.fulfill({ status: 403, json: {} }); });
  await go(page, settings + 'bioactive-inventory&section=settings-substrate-section');
  await expect(chip(page, 'setup-hardware')).toHaveCount(0);
  await expect(page.locator('#passkeys-section')).toBeHidden();
  await page.locator('#soil-litter').fill('Oak');
  await expect(page.locator('#btn-save-baseline')).toBeEnabled();
  await page.locator('#btn-save-baseline').click();
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(saved(first).soil.leaf_litter).toBe('Oak');
  expect(reads).toBe(0);
});

test('the day editor stays closed for a pending removal and opens after a refusal', async ({ page }) => {
  await go(page, settings + 'setup-hardware&section=manage-terrariums-section');
  const sent = Promise.withResolvers(), release = Promise.withResolvers();
  const path = `**/api/terrariums/${first}`;
  await page.route(path, async route => {
    expect(route.request().method()).toBe('DELETE');
    sent.resolve();
    await release.promise;
    await route.fulfill({ status: 409, json: { error: 'Not removed' } });
  });
  await page.locator('#btn-remove-terrarium').click();
  await page.locator('#system-dialog-confirm').click();
  await sent.promise;
  const open = page.locator('#btn-caretaker-toggle');
  const response = page.waitForResponse(path);
  try {
    await expect(page.locator('#tab-settings .settings-container')).toHaveAttribute('inert', '');
    await chip(page, 'environmental-setup').focus();
    await expect(chip(page, 'environmental-setup')).not.toBeFocused();
    await tab(page, 'timeline').click();
    await open.click();
    await expect(page.locator('#caretaker-modal')).toBeHidden();
  } finally { release.resolve(); }
  expect((await response).status()).toBe(409);
  await expect(page.locator('#btn-remove-terrarium')).toBeEnabled();
  await expect(page.locator('#tab-settings .settings-container')).not.toHaveAttribute('inert', '');
  await open.click();
  await expect(page.locator('#txt-caretaker-note')).toBeEditable();
});

test('a closed day draft survives enclosure changes and late input stays open after save', async ({ page }) => {
  await go(page, `/?terrarium=${first}&tab=tab-timeline&date=2026-05-01`);
  const input = page.locator('#txt-caretaker-note');
  const open = page.locator('#btn-caretaker-toggle');
  await open.click();
  await input.fill('First enclosure');
  await input.press('Escape');
  await change(page, 'second');
  await expect(page).toHaveURL(/terrarium=second/);
  await open.click();
  await expect(input).toHaveValue('');
  await input.press('Escape');
  await change(page, first);
  await expect(page).toHaveURL(/terrarium=smoke-enclosure/);
  await open.click();
  await expect(input).toHaveValue('First enclosure');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/caretaker-note?*', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  await page.locator('#btn-save-note').click();
  await expect(page.locator('#btn-save-note')).toBeDisabled();
  await input.press('Escape');
  await expect(input).toBeVisible();
  await input.dispatchEvent('compositionstart');
  await input.fill('Second thought');
  await input.dispatchEvent('compositionend');
  release();
  await expect(page.locator('#btn-save-note')).toBeEnabled();
  await expect(input).toHaveValue('Second thought');
  await expect(input).toBeVisible();
  expect(await unload(page)).toBe(true);
});

test('a committed lifecycle request with a lost response retries exactly and restores discarded fields', async ({ page }) => {
  await go(page, environment);
  await page.locator('#enc-door').fill('Abandoned');
  await chip(page, 'residents-care').click();
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await page.locator('#btn-add-resident').click();
  await page.locator('#system-dialog-confirm').click();
  await page.locator('#lifecycle-create-name').fill('Synthetic');
  await page.locator('#lifecycle-create-species').fill('Smoke species');
  const sent = [];
  await page.route('**/api/residents?*', async route => {
    sent.push(route.request().postDataJSON());
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    if (sent.length === 1) return route.abort();
    await route.fulfill({ response });
  });
  const submit = page.locator('#resident-lifecycle-modal-submit');
  await submit.click();
  await expect(submit).toBeEnabled();
  await expect(page.locator('#resident-lifecycle-modal-error')).toContainText('Retry');
  await submit.click();
  await expect(page.locator('#resident-lifecycle-modal')).toBeHidden();
  expect(sent).toEqual([sent[0], sent[0]]);
  expect(saved(first).residents).toHaveLength(2);
  await chip(page, 'environmental-setup').click();
  await expect(page.locator('#enc-door')).toHaveValue('front');
  await page.locator('#enc-dim').fill('Updated');
  await page.locator('#btn-save-baseline').click();
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(saved(first).enclosure).toMatchObject({ door: 'front', dimensions: 'Updated' });
});

test('a resident day-note retry survives a round trip with its operation ID; access loss clears private drafts', async ({ page }) => {
  const date = '2026-05-01';
  await go(page, `/?terrarium=${first}&tab=tab-timeline&date=${date}`);
  const writes = [];
  await page.route('**/api/resident-notes?*', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes.push(route.request().postDataJSON());
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    if (writes.length === 1) return route.abort();
    await route.fulfill({ response });
  });
  const open = page.locator('#btn-caretaker-toggle');
  const target = page.locator('#caretaker-note-target');
  const note = page.locator('#txt-caretaker-note');
  const save = page.locator('#btn-save-note');
  await open.click();
  await note.fill('Private general draft');
  await target.selectOption('trends-resident');
  await note.fill('Resident only');
  await save.click();
  await expect(save).toHaveText('Retry same note');
  await note.press('Escape');
  await change(page, 'second');
  await expect(page).toHaveURL(/terrarium=second/);
  await page.goBack();
  await expect(page).toHaveURL(/terrarium=smoke-enclosure/);
  await open.click();
  await expect(note).toHaveValue('Private general draft');
  await target.selectOption('trends-resident');
  await expect(note).toHaveValue('Resident only');
  await expect(save).toHaveText('Retry same note');
  await save.click();
  await expect(page.locator('#caretaker-modal')).toBeHidden();
  expect(writes).toEqual([writes[0], writes[0]]);
  expect(writes[0].operation_id).toBeTruthy();
  await page.route('**/api/caretaker-note?*', route => route.fulfill({ status: 403, json: {} }));
  await page.locator('#date-select').fill('2026-05-02');
  await expect(page.locator('[data-caretaker-note-status]:visible').first()).toContainText('Access is no longer available');
  expect(await unload(page)).toBe(false);
  await expect(note).toHaveValue('');
});

test('a retained Overview preference is named and never joins a care save; filters reset on enclosure change', async ({ page }) => {
  await go(page, dashboard);
  await page.locator('#overview-reading-mode').selectOption('mean');
  await expect(page.locator('#settings-dirty-status')).toContainText('Overview reading display');
  await chip(page, 'timelapse-capture').click();
  await page.locator('#timelapse-mode').selectOption('all');
  await page.locator('#timelapse-dark-threshold').press('End');
  await expect(page.locator('#timelapse-dark-threshold')).toHaveValue('100');
  await change(page, 'second');
  await expect(page.locator('#system-dialog-modal')).toContainText('Overview reading display');
  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#timelapse-mode')).toHaveValue('daily-best');
  await expect(page.locator('#timelapse-dark-threshold')).toHaveValue('35');
  await expect(page.locator('#timelapse-dark-value')).toHaveText('35');
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
});

test('shared save and copy stay reachable at phone widths, including enlarged text', async ({ page }, info) => {
  await go(page, environment);
  await expect(page.locator('#baseline-settings-description')).toHaveText('Save applies to all edited care, environment and inventory sections.');
  await expect(page.locator('#settings-camera-setup-section')).not.toContainText(/glare|where the camera is/);
  await expect(page.locator('#dashboard-config-section')).toContainText('Use a camera prefix when multiple cameras share a folder.');
  await expect(page.locator('#live-monitor-mode-form')).toContainText('Start live view for all configured cameras when Overview opens.');
  await page.locator('#enc-door').fill('Edited');
  await chip(page, 'bioactive-inventory').press('Enter');
  await page.locator('#baseline-bioactive').press('Space');
  const actions = page.locator('#baseline-save-actions');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    if (width === 320) await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    await expect(actions).toContainText('Environmental Setup, Bioactive Inventory');
    await actions.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`care-save-${width}.png`) });
    for (const selector of ['#btn-save-baseline', '#baseline-save-summary']) {
      const box = await page.locator(selector).boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
    }
  }
});

test('leaving a hidden invalid resident field directs the shared save back to that field', async ({ page }) => {
  await go(page, settings + 'residents-care');
  const species = page.locator('[data-resident-field="species"]').first();
  await species.fill('');
  await tab(page, 'settings').press('Space');
  await expect(species).toHaveValue('');
  await chip(page, 'bioactive-inventory').click();
  await page.locator('#btn-save-baseline').click();
  await expect(species).toBeVisible();
  await expect(species).toBeFocused();
  await expect(species).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#settings-dirty-status')).toContainText('Residents & Care');
});

test('Back to a different enclosure waits for an uncertain measurement to be resolved', async ({ page }) => {
  await go(page, settings + 'residents-care');
  await change(page, 'second');
  await expect(page).toHaveURL(/terrarium=second/);
  await page.locator('.resident-weight-action').first().click();
  const value = page.locator('#weight-value');
  const writes = [];
  await page.route('**/api/resident-weights?*', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes.push(route.request().postData());
    if (writes.length > 1) return route.continue();
    const savedWeight = await route.fetch();
    expect(savedWeight.status()).toBe(201);
    await route.abort();
  });
  await page.locator('#weight-measured').fill('2026-05-01');
  await value.fill('7.2');
  const save = page.locator('#weight-save');
  await save.click();
  await expect(save).toHaveText('Retry same weight');
  await page.goBack();
  await expect(page).toHaveURL(/terrarium=second/);
  await expect(value).toHaveValue('7.2');
  await expect(value).toBeVisible();
  expect(await unload(page)).toBe(true);
  const replay = page.waitForResponse(r => r.url().includes('/api/resident-weights?') && r.request().method() === 'POST');
  await save.click();
  expect((await replay).status()).toBe(200);
  expect(writes).toEqual([writes[0], writes[0]]);
});

test('a previous unload warning excludes typed values after returning from a confirmed discard', async ({ page }, info) => {
  await go(page, environment);
  await page.locator('#enc-door').fill('Private draft');
  expect(await unload(page)).toBe(true);
  await tab(page, 'timeline').click();
  await page.locator('#system-dialog-confirm').click();
  await expect(page).toHaveURL(/tab=tab-timeline/);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#toast-container')).not.toContainText(/Private draft|enclosureBaseline|Navigation was interrupted|previous page had unsaved changes/i);
  await page.screenshot({ path: info.outputPath('previous-unload-390.png') });
});

test('a sensor-disable confirmation cannot authorize a PATCH after the original editor is replaced', async ({ page }) => {
  const registryFile = path.join(getSmokeNotesDir(), 'terrariums.json');
  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  registry.terrariums.find(row => row.id === first).has_sensors = true;
  fs.writeFileSync(registryFile, JSON.stringify(registry));
  const map = [{ node_id: 'synthetic', node_version: 'a'.repeat(64), unresolved_operation: null,
    probes: [{ channel: 0, terrarium: first, label: 'Upper' }, { channel: 1, terrarium: 'ambient', label: 'heater' }] }];
  await page.route('**/api/sensors/map*', route => route.fulfill({ json: map, headers: { 'X-Sensor-Logical-Series': 'unavailable' } }));
  const patches = [];
  await page.route('**/api/terrariums/*', route => { patches.push(route.request().url()); return route.fulfill({ status: 409, json: {} }); });
  await go(page, dashboard);
  await page.locator('#sensor-assignment-section .settings-section-toggle').click();
  await page.locator('[data-assignment-field="channel"]').first().selectOption('3');
  await expect(page.locator('#settings-dirty-status')).toContainText('Sensor Assignment');
  await page.locator('#edit-terrarium-sensors').uncheck();
  await page.locator('#terrarium-branding-form button[type=submit]').click();
  await expect(page.locator('#system-dialog-modal')).toContainText('Disable sensors');
  // Model a forced registry transition while the asynchronous decision is open.
  // The same ID returns, but it is no longer the editor that requested consent.
  await page.evaluate(async id => {
    const { loadStateFromUrl } = await import('/app/features/core/tab-url-controller.js');
    for (const terrarium of ['second', id]) {
      const url = new URL(location.href);
      url.searchParams.set('terrarium', terrarium);
      history.replaceState(null, '', url);
      loadStateFromUrl();
    }
  }, first);
  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await expect(page.locator('#terrarium-display-name')).toBeEnabled();
  expect(patches).toEqual([]);
});

test('a held care receipt prevents typing, paste and switching; a competing write keeps the next draft', async ({ page, request }) => {
  await go(page, environment);
  const door = page.locator('#enc-door');
  await door.fill('Before');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/baseline?*', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  const save = page.locator('#btn-save-baseline');
  await save.click();
  try {
    await expect.poll(() => saved(first).enclosure.door).toBe('Before');
    await door.focus();
    await page.keyboard.type('Later');
    await page.keyboard.insertText('Pasted');
    await expect(door).not.toBeFocused();
    await expect(door).toHaveValue('Before');
    await change(page, 'second');
    await expect(page.locator('#toast-container')).toContainText('Wait for the enclosure settings update');
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    await expect(page).toHaveURL(/terrarium=smoke-enclosure/);
  } finally { release(); }
  await expect(save).toBeEnabled();
  await door.fill('Next draft');
  const concurrent = await request.post(`/api/baseline?terrarium=${first}`, {
    headers: { 'X-Baseline-Revision': saved(first).context_epoch }, data: { enclosure: { door: 'Concurrent' } }
  });
  expect(concurrent.ok()).toBe(true);
  const rejected = page.waitForResponse(r => r.url().includes('/api/baseline?') && r.request().method() === 'POST');
  await save.click();
  expect((await rejected).status()).toBe(409);
  await expect(door).toHaveValue('Next draft');
  expect(saved(first).enclosure.door).toBe('Concurrent');
  expect(await unload(page)).toBe(true);
});

test('a failed fleet read after leaving Demo cannot reopen the outgoing controls', async ({ page }) => {
  const demo = 'synthetic-demo-only';
  let active = true;
  await page.route('**/api/auth/status*', route => route.fulfill({ json: { enabled: true, authenticated: true, user: { role: 'owner', id: 'synthetic' } } }));
  await page.route('**/api/demo/status', route => route.fulfill({ json: { provisioned: active, terrariumId: demo, generation: 'synthetic' } }));
  await page.route('**/api/demo', route => { active = false; return route.fulfill({ json: { deleted: true } }); });
  await page.route('**/api/terrariums', route => active ? route.fulfill({ json: { scope: 'demo', default_terrarium: demo,
    terrariums: [{ id: demo, name: 'Synthetic Demo', has_camera: false }] } }) : route.fulfill({ status: 503, json: {} }));
  await page.route(`**/api/baseline?terrarium=${demo}`, route => route.fulfill({ json: saved('second') }));
  await page.route(`**/api/config?terrarium=${demo}`, route => route.fulfill({ json: { temperatureUnit: 'c' } }));
  await page.goto(environment, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page).toHaveURL(/terrarium=synthetic-demo-only/);
  await expect(page.locator('#enc-door')).toHaveValue('Side');
  await page.locator('#btn-exit-demo-mode').click();
  await expect(page.locator('#app-loading-splash-retry')).toBeFocused();
  await expect(page.locator('#enc-door')).toBeHidden();
  await expect(page.locator('#tab-settings')).toHaveAttribute('inert', '');
  await expect(page).not.toHaveURL(/synthetic-demo-only/);
});

for (const action of ['provision', 'reset', 'exit']) {
  test(`lost Demo ${action} reply keeps outgoing editors held without a second mutation`, async ({ page }) => {
    const demo = 'synthetic-demo-only';
    let active = action !== 'provision', generation = 'a'.repeat(32);
    const mutations = [];
    await page.route('**/api/auth/status*', route => route.fulfill({ json: { enabled: true, authenticated: true, user: { role: 'owner', id: 'synthetic' } } }));
    await page.route('**/api/demo/status', route => route.fulfill({ json: { provisioned: active, terrariumId: active ? demo : null, generation: active ? generation : null } }));
    await page.route('**/api/terrariums', route => active ? route.fulfill({ json: { scope: 'demo', default_terrarium: demo,
      terrariums: [{ id: demo, name: 'Synthetic Demo', has_camera: false }] } }) : route.continue());
    await page.route(`**/api/baseline?terrarium=${demo}`, route => route.fulfill({ json: saved('second') }));
    await page.route(`**/api/config?terrarium=${demo}`, route => route.fulfill({ json: { temperatureUnit: 'c' } }));
    await page.goto(environment, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#btn-save-baseline')).toBeEnabled();
    await page.locator('#enc-door').fill('Private draft');
    const url = action === 'exit' ? '**/api/demo' : `**/api/demo/${action}`;
    await page.route(url, route => {
      mutations.push(route.request().headers()['x-gaia-demo-generation']);
      active = action !== 'exit';
      generation = 'b'.repeat(32);
      return route.abort();
    });
    const button = action === 'provision' ? '#btn-start-demo-mode' : `#btn-${action}-demo-mode`;
    await page.locator(button).dispatchEvent('click');
    if (action === 'reset') await page.locator('#system-dialog-confirm').click();
    await expect(page.locator('#system-dialog-modal')).toContainText('Environmental Setup');
    await page.locator('#system-dialog-confirm').click();
    await expect(page.locator('#app-loading-splash-retry')).toBeFocused();
    await expect(page.locator('#tab-settings')).toHaveAttribute('inert', '');
    await expect(page.locator('#enc-door')).toHaveValue('Private draft');
    await page.locator(button).dispatchEvent('click');
    expect(mutations).toEqual([action === 'provision' ? undefined : 'a'.repeat(32)]);
  });
}

for (const field of ['dashboard', 'unit']) {
  test(`a confirmed care discard still protects the next ${field} draft`, async ({ page }) => {
    await go(page, environment);
    await page.locator('#enc-door').fill('Discarded');
    await tab(page, 'timeline').click();
    await page.locator('#system-dialog-confirm').click();
    await tab(page, 'settings').click();
    await expect(page.locator('#enc-door')).toHaveValue('front');
    await chip(page, 'setup-hardware').click();
    await page.locator('#dashboard-config-section .settings-section-toggle[aria-expanded="false"]').click();
    const editor = page.locator(field === 'dashboard' ? '#terrarium-display-name' : '#temperature-unit');
    if (field === 'dashboard') await editor.fill('Keep the name');
    else await editor.selectOption('f');
    await change(page, 'second');
    await expect(page.locator('#system-dialog-modal')).toContainText(field === 'dashboard' ? 'Dashboard Configuration' : 'Temperature unit');
    await page.locator('#system-dialog-cancel').click();
    await expect(page).toHaveURL(/terrarium=smoke-enclosure/);
    await expect(editor).toHaveValue(field === 'dashboard' ? 'Keep the name' : 'f');
  });
}

test('a discarded temperature draft reloads after returning through a cached enclosure', async ({ page }) => {
  await go(page, dashboard);
  const unit = page.locator('#temperature-unit');
  await change(page, 'second');
  await expect(page.locator('#terrarium-display-name')).toHaveValue('Second');
  await expect(unit).toBeEnabled();
  await change(page, first);
  await expect(page.locator('#terrarium-display-name')).toHaveValue('Smoke Enclosure');
  await expect(unit).toBeEnabled();
  await unit.selectOption('f');
  await tab(page, 'timeline').click();
  await page.locator('#system-dialog-confirm').click();
  await tab(page, 'settings').click();
  await expect(unit).toHaveValue('c');
  await chip(page, 'environmental-setup').click();
  await expect(page.locator('#btn-save-baseline')).toBeEnabled();
  await expect(page.locator('#baseline-load-status')).toBeHidden();
});

test('a recovery read before a late rename cannot turn a theme edit into a rename', async ({ page, request }) => {
  await go(page, dashboard);
  const path = `/api/terrariums/${first}`;
  const name = page.locator('#terrarium-display-name');
  const save = page.locator('#terrarium-branding-form button[type=submit]');
  const waiting = Promise.withResolvers(), timeout = Promise.withResolvers(), writes = [];
  await page.route(`**${path}`, async route => {
    writes.push(route.request().postDataJSON());
    if (writes.length > 1) return route.continue();
    waiting.resolve();
    await timeout.promise;
    return route.fulfill({ status: 504, json: {} });
  });
  await name.fill('Late name');
  await save.click();
  await waiting.promise;
  await change(page, 'second');
  await expect(name).toHaveValue('Second');
  await change(page, first);
  await expect(name).toHaveValue('Smoke Enclosure');
  await page.locator('#terrarium-theme').selectOption('wetlands');
  const read = page.waitForResponse('**/api/terrariums');
  timeout.resolve();
  expect((await read).ok()).toBe(true);
  await expect(page.locator('#toast-container')).toContainText('Dashboard save interrupted');
  expect(writes).toEqual([{ name: 'Late name' }]);
  expect((await request.patch(path, { data: writes[0] })).ok()).toBe(true);
  const done = page.waitForResponse(`**${path}`);
  await save.click();
  const result = await (await done).json();
  expect(writes[1]).toEqual({ theme: 'wetlands' });
  expect(result.terrariums.find(t => t.id === first)).toMatchObject({ name: 'Late name', theme: 'wetlands' });
});

for (const reply of ['delayed', 'lost']) test(`a ${reply} rename and a newer theme edit both survive the next save`, async ({ page }) => {
  await go(page, dashboard);
  const name = page.locator('#terrarium-display-name');
  const theme = page.locator('#terrarium-theme');
  const save = page.locator('#terrarium-branding-form button[type=submit]');
  const gate = Promise.withResolvers();
  const stored = Promise.withResolvers();
  const writes = [];
  const path = `**/api/terrariums/${first}`;
  await page.route(path, async route => {
    writes.push(route.request().postDataJSON());
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    if (writes.length === 1) {
      stored.resolve();
      await gate.promise;
      if (reply === 'lost') return route.abort();
    }
    await route.fulfill({ response });
  });
  await name.fill('Submitted');
  await save.click();
  await stored.promise;
  await change(page, 'second');
  await expect(name).toHaveValue('Second');
  await change(page, first);
  await expect(name).toHaveValue('Smoke Enclosure');
  await theme.selectOption('wetlands');
  const receipt = page.waitForResponse(reply === 'lost' ? '**/api/terrariums' : path);
  gate.resolve();
  await receipt;
  await page.waitForLoadState('networkidle');
  await expect(name).toHaveValue('Submitted');
  await expect(page.locator('#btn-save-baseline')).toHaveText('Save changes to Submitted');
  await expect(theme).toHaveValue('wetlands');
  const done = page.waitForResponse(path);
  await save.click();
  const result = await (await done).json();
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual({ theme: 'wetlands' });
  expect(result.terrariums.find(t => t.id === first)).toMatchObject({ name: 'Submitted', theme: 'wetlands' });
});

test('Back keeps the exact resident creation request during submission and a lost reply', async ({ page }) => {
  await go(page, settings + 'residents-care');
  await change(page, 'second');
  await expect(page).toHaveURL(/terrarium=second/);
  await page.locator('#btn-add-resident').click();
  await page.locator('#lifecycle-create-name').fill('Synthetic');
  await page.locator('#lifecycle-create-species').fill('Smoke species');
  const calls = [], held = Promise.withResolvers(), sent = Promise.withResolvers();
  await page.route('**/api/residents?*', async route => {
    calls.push(route.request().postDataJSON());
    if (calls.length === 2) return route.fulfill({ status: 409, json: { code: 'LIFECYCLE_LOCK_BUSY' } });
    const result = await route.fetch();
    expect(result.ok()).toBe(true);
    if (calls.length > 1) return route.fulfill({ response: result });
    sent.resolve();
    await held.promise;
    await route.abort();
  });
  const submit = page.locator('#resident-lifecycle-modal-submit');
  await submit.click();
  await sent.promise;
  try {
    await expect(page.locator('.lifecycle-modal-card')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('.lifecycle-modal-card')).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL(/terrarium=second/);
    await expect(submit).toBeDisabled();
    expect(await unload(page)).toBe(true);
  } finally { held.resolve(); }
  await expect(page.locator('#resident-lifecycle-modal-error')).toContainText('Retry');
  await expect(submit).toBeFocused();
  await page.evaluate(() => {
    history.pushState({}, '', '/?tab=tab-timeline&terrarium=second');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page).toHaveURL(/tab=tab-settings/);
  await expect(submit).toHaveText('Retry same change');
  await page.keyboard.press('Tab');
  await expect(page.locator('#resident-lifecycle-modal-close')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(submit).toBeFocused();
  for (const dismiss of [() => page.keyboard.press('Escape'), () => page.locator('#resident-lifecycle-modal-cancel').click(),
    () => page.locator('#resident-lifecycle-modal-close').click(), () => page.locator('#resident-lifecycle-modal').click({ position: { x: 2, y: 2 } })]) {
    await dismiss();
    await expect(page.locator('#system-dialog-modal')).toContainText('exact retry');
    await page.locator('#system-dialog-cancel').click();
    await expect(submit).toHaveText('Retry same change');
    expect(calls).toHaveLength(1);
  }
  await page.goBack();
  await expect(page).toHaveURL(/terrarium=second/);
  await expect(submit).toBeEnabled();
  expect(await unload(page)).toBe(true);
  await submit.click();
  await expect(page.locator('#resident-lifecycle-modal-error')).toContainText('busy');
  await expect(submit).toHaveText('Retry same change');
  expect(await unload(page)).toBe(true);
  await submit.click();
  await expect(page.locator('#resident-lifecycle-modal')).toBeHidden();
  expect(calls).toEqual([calls[0], calls[0], calls[0]]);
  expect(saved('second').residents).toHaveLength(2);
});

test('a timelapse-only draft needs discard consent on enclosure change', async ({ page }) => {
  await go(page, settings + 'timelapse-capture');
  const output = page.locator('#timelapse-output');
  await output.selectOption('dated');
  await page.locator('.timelapse-range summary').click();
  const date = page.locator('#timelapse-start-date');
  await date.fill('2026-04-29');
  await page.evaluate(async () => {
    const { openReports } = await import('/app/features/core/tab-url-controller.js');
    void openReports();
  });
  await expect(page).toHaveURL(/tab=tab-reports/);
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await tab(page, 'settings').click();
  await expect(output).toHaveValue('dated');
  await expect(date).toHaveValue('2026-04-29');
  await change(page, 'second');
  await expect(page.locator('#system-dialog-modal')).toContainText(/timelapse/i);
  await page.locator('#system-dialog-cancel').click();
  await expect(output).toHaveValue('dated');
  await expect(date).toHaveValue('2026-04-29');
  await change(page, 'second');
  await page.locator('#system-dialog-confirm').click();
  await expect(page).toHaveURL(/terrarium=second/);
  await expect(output).toHaveValue('overwrite');
  await expect(date).toHaveValue('');
});

test('the shared Save lists a deleted schedule row alongside inventory before submitting both', async ({ page }) => {
  const data = saved(first);
  data.schedules.main_lights = [{ start_time: '08:00', end_time: '15:00', max_intensity_pct: 80, label: 'Day' }];
  data.context_epoch = contextEpoch(data);
  fs.writeFileSync(file(first), JSON.stringify(data));
  await go(page, settings + 'bioactive-inventory&section=settings-substrate-section');
  await page.locator('#soil-litter').fill('Oak');
  await chip(page, 'environmental-setup').click();
  await page.locator('#settings-lighting-section .settings-section-toggle').click();
  const summary = page.locator('#baseline-save-summary');
  await expect(summary).toHaveText('Changes: Bioactive Inventory');
  await page.locator('#table-main-lights tbody .danger').click();
  await expect(summary).toHaveText('Changes: Environmental Setup, Bioactive Inventory');
  await page.locator('#btn-save-baseline').click();
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(saved(first).soil.leaf_litter).toBe('Oak');
  expect(saved(first).schedules.main_lights).toEqual([]);
});

test('the protected export link keeps care edits named in the shared save', async ({ page, request }) => {
  const feature = await request.put('/api/experimental-features', { data: { feature: 'blue_whale', enabled: true } });
  expect(feature.ok()).toBe(true);
  await go(page, environment);
  await page.locator('#enc-door').fill('Side');
  await chip(page, 'data-support').click();
  await page.getByText('What stays outside this archive?', { exact: true }).click();
  await page.locator('#backup-protected-profile-link').click();
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await expect(page).toHaveURL(/settings=residents-care/);
  await chip(page, 'bioactive-inventory').click();
  await page.locator('#settings-substrate-section .settings-section-toggle').click();
  await page.locator('#soil-litter').fill('Oak');
  await expect(page.locator('#baseline-save-summary')).toHaveText('Changes: Environmental Setup, Bioactive Inventory');
  const write = page.waitForRequest(r => r.url().includes('/api/baseline?') && r.method() === 'POST');
  await page.locator('#btn-save-baseline').click();
  expect((await write).postDataJSON()).toMatchObject({ enclosure: { door: 'Side' }, soil: { leaf_litter: 'Oak' } });
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(saved(first)).toMatchObject({ enclosure: { door: 'Side' }, soil: { leaf_litter: 'Oak' } });
});

test('an unanswered legacy save protects a later reversion until the saved version is checked', async ({ page, request }) => {
  const feature = await request.put('/api/experimental-features', { data: { feature: 'blue_whale', enabled: true } });
  expect(feature.ok()).toBe(true);
  const exports = [];
  await page.route('**/api/backup/export/jobs/protected-resident-profile*', route => {
    exports.push(route.request().method());
    return route.abort();
  });
  await go(page, settings + 'residents-care');
  await page.locator('.resident-archive').click();
  await page.locator('#lifecycle-archive-reason').selectOption({ index: 1 });
  await page.locator('#resident-lifecycle-modal-submit').click();
  await page.locator('.resident-legacy-profile').click();
  const story = page.locator('#legacy-profile-story');
  const save = page.locator('#btn-save-legacy-profile');
  await story.fill('Original');
  await save.click();
  await expect(page.locator('#legacy-profile-save-state')).toHaveText('Saved.');
  const committed = Promise.withResolvers(), reply = Promise.withResolvers();
  await page.route('**/api/residents/*/profile?*', async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    committed.resolve();
    await reply.promise;
    await route.abort();
  }, { times: 1 });
  await story.fill('Submitted');
  await save.click();
  await committed.promise;
  await story.fill('Original');
  const createExport = page.locator('#btn-create-protected-export');
  await createExport.click();
  await expect(page.locator('#legacy-profile-export-status')).toContainText('Check the saved profile');
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  reply.resolve();
  await expect(save).toBeEnabled();
  await expect(page.locator('#legacy-profile-save-state')).toContainText('Unsaved');
  await createExport.click();
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  expect(exports).toEqual([]);
  expect(await unload(page)).toBe(true);
  await story.press('Escape');
  await expect(page.locator('#system-dialog-modal')).toContainText('may have taken effect');
  await page.locator('#system-dialog-cancel').click();
  await expect(story).toHaveValue('Original');
  await save.click();
  await page.locator('#btn-legacy-profile-refresh').click();
  await expect(page.locator('#legacy-profile-saved-copy')).toContainText('Submitted');
  await expect(story).toHaveValue('Original');
  await save.click();
  await expect(page.locator('#legacy-profile-save-state')).toHaveText('Saved.');
  expect(await unload(page)).toBe(false);
  await createExport.click();
  await expect(page.locator('#system-dialog-modal')).toContainText('Create protected export?');
  await page.locator('#system-dialog-cancel').click();
  expect(exports).toEqual([]);
});

test('adding and removing rows updates the summary immediately for all schedules and care profiles', async ({ page }) => {
  await go(page, settings + 'bioactive-inventory&section=settings-substrate-section');
  await page.locator('#soil-litter').fill('Oak');
  const summary = page.locator('#baseline-save-summary');
  await chip(page, 'environmental-setup').click();
  for (const table of ['main-lights', 'uvb-lights', 'fogger', 'mist-king', 'ventilation']) {
    const add = page.locator(`[data-schedule-add="table-${table}"]`);
    if (!await add.isVisible()) await page.locator('.settings-section').filter({ has: add }).locator('.settings-section-toggle').click();
    await add.click();
    await expect(summary).toHaveText('Changes: Environmental Setup, Bioactive Inventory');
    await chip(page, 'bioactive-inventory').click();
    await expect(summary).toHaveText('Changes: Environmental Setup, Bioactive Inventory');
    await chip(page, 'environmental-setup').click();
    await page.locator(`#table-${table} tbody .danger`).last().click();
    await expect(summary).toHaveText('Changes: Bioactive Inventory');
  }
  await chip(page, 'residents-care').click();
  await page.locator('#settings-care-profiles-section .settings-section-toggle').click();
  await page.locator('#btn-add-care-profile').click();
  await expect(summary).toHaveText('Changes: Residents & Care, Bioactive Inventory');
});
