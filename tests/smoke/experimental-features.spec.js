'use strict';

const fs = require('fs');
const path = require('path');
const { expect, test, getSmokeNotesDir } = require('./smoke-server-fixture');
const { seedTrendsWorkspace, seedDownloadWorkspace, createSmokePage } = require('./trends-loading-helpers');

function resetExperimentalState() {
  const notes = getSmokeNotesDir();
  fs.rmSync(path.join(notes, 'auth', 'experimental-features.json'), { force: true });
}

const FLAGS = '/api/experimental-features';
const SETTINGS = '/?tab=tab-settings&settings=setup-hardware&section=experimental-features-section';
const DATA_SUPPORT = '/?tab=tab-settings&settings=data-support';
const BACKUP_LABEL = 'Backup & Restore';
const pathOf = request => new URL(request.url()).pathname;

test.describe('timelapse touch controls', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  test('filter row edges activate just the named switch, including at 320px with doubled text', async ({ page }) => {
    seedTrendsWorkspace();
    await page.route('https://**', route => route.abort());
    await page.route('**/api/sensors/scan*', route => route.fulfill({ json: { channels: [] } }));
    await open(page, '/?tab=tab-settings&settings=timelapse-capture');
    await page.locator('#timelapse-mode').selectOption('all');
    const row = page.locator('.timelapse-filter-head').first();
    const control = row.getByRole('switch', { name: 'Darkness filter' });
    for (const width of [390, 320]) {
      if (width === 320) {
        await page.setViewportSize({ width, height: 844 });
        await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      }
      await row.evaluate(el => el.scrollIntoView({ block: 'center' }));
      const { x, y, height, width: w } = await row.boundingBox();
      expect(height).toBeGreaterThanOrEqual(44);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x + w).toBeLessThanOrEqual(width);
      for (const [dx, dy] of [[2, height / 2], [w - 2, height / 2], [w / 2, 2], [w / 2, height - 2]]) {
        const was = await control.isChecked();
        await page.touchscreen.tap(x + dx, y + dy);
        await expect(control).toBeChecked({ checked: !was });
        await expect(page.locator('#timelapse-dark-threshold')).toBeEnabled({ enabled: !was });
        await expect(page.locator('#timelapse-blur-enabled')).toBeChecked();
      }
    }
  });
});

function experimentalRequests(requests, feature) {
  return requests.filter(request => {
    const pathname = pathOf(request);
    return (feature !== 'keeper_ai' && pathname.startsWith('/api/backup'))
      || (feature !== 'blue_whale' && pathname.startsWith('/api/keeper-ai'));
  });
}

async function settleTextLayout(page) {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

async function narrowLayoutMetrics(page) {
  return page.evaluate(() => {
    const rect = selector => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return { left: box.left, right: box.right, width: box.width, height: box.height };
    };
    const overflowing = [...document.querySelectorAll('body *')]
      .filter(element => {
        const box = element.getBoundingClientRect();
        return box.right > innerWidth + .5 || box.left < -.5;
      })
      .slice(0, 12)
      .map(element => ({ id: element.id, className: element.className, tag: element.tagName,
        left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right }));
    return {
      innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      card: rect('#experimental-features-section'),
      controls: [...document.querySelectorAll('#experimental-features-section .experimental-features-switch')]
        .filter(label => !label.closest('[hidden]'))
        .map(label => rect(`label:has(#${label.querySelector('input').id})`)),
      overflowing
    };
  });
}

async function prepareExperimentalPage(info, viewport) {
  seedTrendsWorkspace();
  resetExperimentalState();
  const { page, cleanup, consoleErrors } = await createSmokePage(test, info, {
    viewport, reducedMotion: 'reduce'
  });
  const requests = [];
  const serverErrors = [];
  page.on('request', request => requests.push(request));
  page.on('response', response => { if (response.status() >= 500) serverErrors.push(new URL(response.url()).pathname); });
  // Reveal and layout journeys do not exercise provider/backup protocols. Keep
  // those unrelated services deterministic and successful here; the separate
  // error test below owns the intentional 503 state.
  await page.route('**/api/keeper-ai/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ configured: false, enabled: false, validated: false, model: null, daily_limit: 20, usage: { calls: 0 } }) }));
  await page.route('**/api/backup/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) }));
  await page.route('**/api/sensors/scan*', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ channels: [] }) }));
  return { page, cleanup, consoleErrors, requests, serverErrors };
}

async function open(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();
}

function getSwitches(page) {
  return {
    keeper: page.getByRole('switch', { name: 'Keeper AI', exact: true }),
    backup: page.getByRole('switch', { name: BACKUP_LABEL, exact: true })
  };
}

async function expectPair(page, keeper_ai, blue_whale) {
  const { keeper, backup } = getSwitches(page);
  await expect(keeper).toHaveAttribute('id', 'experimental-keeper-ai-enabled');
  await expect(backup).toHaveAttribute('id', 'experimental-blue-whale-enabled');
  await expect(page.locator('#experimental-blue-whale-label')).toHaveText(BACKUP_LABEL);
  await expect(keeper).toBeEnabled();
  await expect(backup).toBeEnabled();
  await expect(keeper).toBeChecked({ checked: keeper_ai });
  await expect(backup).toBeChecked({ checked: blue_whale });
  const response = await page.request.get(FLAGS);
  expect(response.ok()).toBe(true);
  expect(response.headers()['cache-control']).toBe('no-store');
  expect(await response.json()).toEqual({ features: { keeper_ai, blue_whale } });
  const file = path.join(getSmokeNotesDir(), 'auth', 'experimental-features.json');
  if (fs.existsSync(file) || keeper_ai || blue_whale) {
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ features: { keeper_ai, blue_whale } });
  }
}

test('timelapse distinguishes this browser and enclosure from Generate and Save', async ({ page }, info) => {
  seedDownloadWorkspace();
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.abort());
  await page.route('**/api/sensors/scan*', route => route.fulfill({ json: { channels: [] } }));
  await page.setViewportSize({ width: 320, height: 844 });
  const renders = [];
  await page.route('**/api/timelapse/render?*', route => {
    renders.push(route.request().postDataJSON());
    return route.fulfill({ status: renders.length === 1 ? 503 : 200, json: renders.length === 1 ? { message: 'Try again.' } : { status: 'started' } });
  });
  const first = 'smoke-enclosure';
  const url = `/?terrarium=${first}&tab=tab-settings&settings=timelapse-capture`;
  const directory = path.join(getSmokeNotesDir(), first);
  const config = () => fs.readFileSync(path.join(directory, 'config.json'), 'utf8');
  const baseline = () => fs.readFileSync(path.join(directory, 'enclosure_baseline.json'), 'utf8');
  const change = id => page.locator('#terrarium-switcher').selectOption(id, { force: true });
  const stabilize = page.locator('#timelapse-stabilize');
  const scale = page.locator('#timelapse-downscale-hd');
  const fade = page.locator('#timelapse-crossfade');
  await open(page, url);
  await expect(stabilize).toBeEnabled();
  const saved = config();
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await expect(stabilize).toHaveAccessibleDescription('Browser saves per enclosure. Original framing on failure.');
  await expect(scale).toHaveAccessibleDescription(/On Generate: downscaling/);
  await expect(fade).toHaveAccessibleDescription(/On Generate: .*cross-fade/);
  await stabilize.press('Space');
  await expect(stabilize).not.toBeChecked();
  expect(await page.evaluate(() => localStorage.getItem('gaia:timelapse-stabilize:smoke-enclosure'))).toBe('false');
  expect(config()).toBe(saved);
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  await info.attach('Browser preference at 320px doubled text', { body: await page.screenshot(), contentType: 'image/png' });
  const context = await page.context().browser().newContext();
  try {
    const peer = await context.newPage();
    await peer.route('https://**', route => route.abort());
    await peer.goto(page.url());
    await expect(peer.locator('#app-loading-splash')).toBeHidden();
    await expect(peer.locator('#timelapse-stabilize')).toBeChecked();
    expect(await peer.evaluate(() => localStorage.getItem('gaia:timelapse-stabilize:smoke-enclosure'))).toBeNull();
  } finally { await context.close(); }
  await change('second');
  await expect(page).toHaveURL(/terrarium=second/);
  await expect(stabilize).toBeChecked();
  await change(first);
  await expect(page).toHaveURL(/terrarium=smoke-enclosure/);
  await expect(stabilize).not.toBeChecked();
  await scale.press('Space');
  await fade.press('Space');
  await change('second');
  await expect(page.locator('#system-dialog-modal')).toContainText(/timelapse/i);
  await page.keyboard.press('Escape');
  await expect(scale).toBeChecked();
  await expect(fade).not.toBeChecked();
  expect(renders).toEqual([]);
  async function generate(attempt) {
    await page.locator('#btn-generate-timelapse').press('Enter');
    await expect.poll(() => renders.length).toBe(attempt);
    expect(renders.at(-1)).toMatchObject({ downscaleHd: true, crossfade: false, stabilize: false });
  }
  await generate(1);
  await expect(page.locator('#timelapse-render-status')).toContainText('Try again.');
  await generate(2);
  await expect(page.locator('#toast-container')).toContainText('Timelapse generation started!');
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  await open(page, url);
  await expect(scale).not.toBeChecked();
  await expect(fade).toBeChecked();
  await expect(stabilize).not.toBeChecked();
  expect(config()).toBe(saved);
  const before = baseline();
  await page.locator('#settings-subpage-chip-bioactive-inventory').click();
  const bioactive = page.locator('#baseline-bioactive');
  await expect(bioactive).toHaveAccessibleDescription(/Save to keep this setting/);
  await bioactive.press('Space');
  expect(baseline()).toBe(before);
  await bioactive.press('Space');
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  await bioactive.press('Space');
  await page.locator('#btn-save-baseline').click();
  await expect.poll(() => JSON.parse(baseline()).bioactive).toBe(false);
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  await open(page, url);
  await expect(stabilize).not.toBeChecked();
  await page.locator('#settings-subpage-chip-bioactive-inventory').click();
  await expect(bioactive).not.toBeChecked();
  expect(renders).toHaveLength(2);
});

async function expectSurfaces(page, requests, { keeper, backup }) {
  const start = requests.length;
  await open(page, `${DATA_SUPPORT}&section=support-diagnostics-section`);
  await expect(page.locator('#support-diagnostics-section')).toBeVisible();
  await expect(page.locator('#historical-archive-section')).toHaveCount(0);
  if (backup) {
    await expect(page.locator('#data-protection-section .experimental-badge').first()).toBeVisible();
    // The Settings page marks this section as collapsed until its own toggle opens it.
    await page.locator('#data-protection-section .settings-section-toggle').click();
    await expect.poll(() => experimentalRequests(requests.slice(start), 'blue_whale').length).toBeGreaterThan(0);
  } else await expect(page.locator('#data-protection-section')).toBeHidden();
  if (keeper) await expect(page.locator('#keeper-ai-settings-section .experimental-badge').first()).toBeVisible();
  else await expect(page.locator('#keeper-ai-settings-section')).toBeHidden();

  await open(page, '/?tab=tab-reports');
  await expect(page.locator('#reports-form')).toBeVisible();
  if (keeper) await expect(page.locator('#keeper-review .experimental-badge').first()).toBeVisible();
  else {
    await expect(page.locator('#keeper-review')).toBeHidden();
    expect(experimentalRequests(requests.slice(start), 'keeper_ai')).toEqual([]);
  }
  if (!backup) expect(experimentalRequests(requests.slice(start), 'blue_whale')).toEqual([]);
}

async function expectFit(page) {
  await settleTextLayout(page);
  const layout = await narrowLayoutMetrics(page);
  expect(layout.scrollWidth, JSON.stringify(layout)).toBeLessThanOrEqual(layout.innerWidth);
  expect(layout.card.right, JSON.stringify(layout)).toBeLessThanOrEqual(layout.innerWidth + .5);
  for (const control of layout.controls) {
    expect(control.right, JSON.stringify(layout)).toBeLessThanOrEqual(layout.innerWidth + .5);
    expect(control.height).toBeGreaterThanOrEqual(44);
  }
}

async function expectCompactOffRows(page, count) {
  const card = page.locator('#experimental-features-section');
  await expect(card.locator('.section-desc')).toHaveText('Installation-wide. Saving starts immediately.');
  await expect(card).not.toContainText('New experimental entry points stay hidden.');
  const status = card.locator('.experimental-features-control:not([hidden]) .experimental-features-status[data-state="off"]');
  await expect(status).toHaveCount(count);
  await settleTextLayout(page);
  const layouts = await status.evaluateAll(regions => regions.map(region => {
    const row = region.closest('.experimental-features-control');
    const label = row.querySelector('.experimental-features-switch');
    const style = getComputedStyle(row);
    const verticalInsets = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth']
      .reduce((sum, key) => sum + parseFloat(style[key]), 0);
    return {
      message: region.textContent,
      extraHeight: row.getBoundingClientRect().height - label.getBoundingClientRect().height - verticalInsets
    };
  }));
  for (const layout of layouts) {
    expect(layout.message).toBe('');
    expect(layout.extraHeight, 'Off row reserves no height below its switch').toBeCloseTo(0, 0);
  }
}

async function capture(page, info, filename, selector) {
  await settleTextLayout(page);
  const options = { path: info.outputPath(filename), animations: 'disabled' };
  if (selector) await page.locator(selector).screenshot(options);
  else await page.screenshot({ ...options, fullPage: true });
  return options.path;
}

for (const [name, width, height] of [['desktop', 1280, 900], ['390', 390, 844], ['320', 320, 760]]) {
  test(`Independent native switches persist all four states and reveal only eligible surfaces at ${name}`, async ({}, info) => {
    test.setTimeout(60_000);
    const { page, cleanup, consoleErrors, requests, serverErrors } = await prepareExperimentalPage(info, { width, height });
    try {
      await open(page, SETTINGS);
      await expectPair(page, false, false);
      await expect(page.locator('#experimental-timelapse-buffer-enabled')).toHaveCount(0);
      expect((await page.request.put(FLAGS, { data: { feature: 'timelapse_buffer', enabled: true } })).status()).toBe(400);
      await expectFit(page);
      await expectCompactOffRows(page, 3);
      const bothOffFile = `experimental-${name}-both-off.png`;
      const bothOffPath = await capture(page, info, bothOffFile, '#experimental-features-section');
      await info.attach(bothOffFile, { path: bothOffPath, contentType: 'image/png' });
      expect(experimentalRequests(requests)).toEqual([]);
      await expectSurfaces(page, requests, { keeper: false, backup: false });

      await open(page, SETTINGS);
      const { keeper, backup } = getSwitches(page);
      await keeper.focus();
      await keeper.press('Space');
      await expectPair(page, true, false);
      await expect(keeper).toBeFocused();
      await expect(page.locator('#settings-dirty-status')).toBeHidden();
      await open(page, SETTINGS);
      await expectPair(page, true, false);
      await expectCompactOffRows(page, 2);
      await capture(page, info, `experimental-${name}-keeper-only.png`, '#experimental-features-section');
      await expectSurfaces(page, requests, { keeper: true, backup: false });
      if (width === 390) await capture(page, info, 'experimental-390-reports-keeper-only.png');

      await open(page, SETTINGS);
      await page.locator('#experimental-blue-whale-label').click();
      await expectPair(page, true, true);
      await open(page, SETTINGS);
      await expectPair(page, true, true);
      await capture(page, info, `experimental-${name}-both-on.png`);
      await expectSurfaces(page, requests, { keeper: true, backup: true });

      await open(page, SETTINGS);
      await keeper.click();
      await expectPair(page, false, true);
      await open(page, SETTINGS);
      await expectPair(page, false, true);
      await expectCompactOffRows(page, 2);
      await capture(page, info, `experimental-${name}-backup-only.png`, '#experimental-features-section');
      await expectSurfaces(page, requests, { keeper: false, backup: true });

      await open(page, SETTINGS);
      await backup.click();
      await expectPair(page, false, false);
      expect(requests.filter(request => pathOf(request) === FLAGS && request.method() === 'PUT').map(request => request.postDataJSON())).toEqual([
        { feature: 'keeper_ai', enabled: true }, { feature: 'blue_whale', enabled: true },
        { feature: 'keeper_ai', enabled: false }, { feature: 'blue_whale', enabled: false }
      ]);
      expect(serverErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  test(`Interrupted restore recovery remains available with both experimental features off at ${name}`, async ({}, info) => {
    test.setTimeout(60_000);
    const { page, cleanup, consoleErrors, requests, serverErrors } = await prepareExperimentalPage(info, { width, height });
    try {
      await open(page, SETTINGS);
      await expectPair(page, false, false);
      const startRecovery = requests.length;
      const recoveryId = 'synthetic-recovery-job';
      const recoveryHash = 'a'.repeat(64);
      await page.route(`**/api/backup/restore/jobs/${recoveryId}`, route => route.fulfill({
        json: { id: recoveryId, sha256: recoveryHash, status: 'applied', mode: 'overwrite', completion_pending: true }
      }));
      await page.route(`**/api/backup/restore/jobs/${recoveryId}/apply`, route => route.fulfill({ json: { success: true, job_id: recoveryId, mode: 'overwrite', completion_pending: false, files_written: [] } }));
      await page.evaluate(({ id, sha256 }) => localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id, sha256, mode: 'overwrite', completion_pending: true })), { id: recoveryId, sha256: recoveryHash });
      await open(page, `${DATA_SUPPORT}&section=data-protection-section`);
      await expect(page.locator('#data-protection-section')).toBeVisible();
      await expect(page.locator('#btn-restore-apply')).toHaveText('Finish restore');
      await expect(page.locator('#backup-selective')).toBeVisible();
      await expect(page.locator('#backup-selection-fields')).toBeHidden();
      await expect(page.locator('#restore-archive-file')).toBeHidden();
      const notice = page.locator('#data-protection-section [data-experimental-recovery-notice]');
      await expect(notice).toHaveCount(1);
      await expect(notice).toHaveAttribute('role', 'status');
      await capture(page, info, `experimental-${name}-recovery-only.png`);
      await page.locator('#btn-restore-apply').click();
      await expect(page.getByRole('dialog', { name: 'Finish this restore?' })).toContainText(`Archive confirmation: ${recoveryHash}`);
      await page.locator('#system-dialog-confirm').click();
      await expect(page.locator('#restore-preview-output')).toContainText('Restore completion recorded');
      await expect(page.locator('#btn-restore-dry-run')).toBeDisabled();
      const recoveryRequests = experimentalRequests(requests.slice(startRecovery)).map(pathOf);
      expect(recoveryRequests).toContain(`/api/backup/restore/jobs/${recoveryId}`);
      expect(recoveryRequests).toContain(`/api/backup/restore/jobs/${recoveryId}/apply`);
      expect(recoveryRequests.every(value => value === `/api/backup/restore/jobs/${recoveryId}` || value === `/api/backup/restore/jobs/${recoveryId}/apply`)).toBe(true);
      await open(page, `${DATA_SUPPORT}&section=support-diagnostics-section`);
      await expect(page.locator('#support-diagnostics-section')).toBeVisible();
      await expect(page.locator('#historical-archive-section')).toHaveCount(0);
      await expect(page.locator('#data-protection-section')).toBeHidden();
      await expect(page.locator('#keeper-ai-settings-section')).toBeHidden();
      await open(page, '/?tab=tab-reports');
      await expect(page.locator('#reports-form')).toBeVisible();
      await expect(page.locator('#keeper-review')).toBeHidden();

      expect(serverErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await cleanup();
    }
  });
}

test('Experimental features fits 390px at 200% text and keeps its enabled badge compact', async ({}, info) => {
  const { page, cleanup, consoleErrors, serverErrors } = await prepareExperimentalPage(info, { width: 390, height: 844 });
  try {
    await open(page, SETTINGS);
    const { keeper, backup } = getSwitches(page);
    await keeper.click();
    await expectPair(page, true, false);
    await backup.click();
    await expectPair(page, true, true);
    await open(page, SETTINGS);
    await expectPair(page, true, true);
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await expectFit(page);
    await capture(page, info, 'experimental-390-200pct-on.png');
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });

    await open(page, `${DATA_SUPPORT}&section=data-protection-section`);
    const badge = page.locator('#data-protection-section .experimental-badge').first();
    await expect(badge).toBeVisible();
    const badgeHeight = await badge.evaluate(element => element.getBoundingClientRect().height);
    expect(badgeHeight).toBeLessThan(32);
    await capture(page, info, 'experimental-390-data-support-on.png');

    await open(page, SETTINGS);
    await keeper.click();
    await expectPair(page, false, true);
    await backup.click();
    await expectPair(page, false, false);
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await expectFit(page);
    await expectCompactOffRows(page, 3);
    await capture(page, info, 'experimental-390-200pct-off.png', '#experimental-features-section');
    expect(serverErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await cleanup();
  }
});

test('Read failures stay closed; an uncertain save affects only its own row until reload checks the server', async ({}, info) => {
  const { page, cleanup, requests } = await prepareExperimentalPage(info, { width: 390, height: 844 });
  let release, releaseReload;
  try {
    const card = page.locator('#experimental-features-section');
    const keeperStatus = page.locator('#experimental-keeper-ai-status');
    const backupStatus = page.locator('#experimental-blue-whale-status');
    const flagMethods = () => requests.filter(request => pathOf(request) === FLAGS).map(request => request.method());
    const { keeper, backup } = getSwitches(page);
    await page.route(`**${FLAGS}`, route => route.fulfill({ status: 503, json: { error: 'synthetic unavailable' } }));
    await open(page, SETTINGS);
    for (const status of [keeperStatus, backupStatus]) await expect(status).toHaveText('Couldn’t verify the saved setting. Reload to check.');
    await expect(keeper).toHaveAccessibleDescription('Couldn’t verify the saved setting. Reload to check.');
    await expect(keeper).toBeDisabled();
    await expect(backup).toBeDisabled();
    await expect(card.getByRole('button')).toHaveCount(0);
    expect(experimentalRequests(requests)).toEqual([]);
    await expect(page.locator('#data-protection-section')).toBeHidden();
    await expect(page.locator('#keeper-ai-settings-section')).toBeHidden();
    await page.unroute(`**${FLAGS}`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expectPair(page, false, false);
    await backup.click();
    await expectPair(page, false, true);

    const hold = new Promise(resolve => { release = resolve; });
    const holdReload = new Promise(resolve => { releaseReload = resolve; });
    await page.route(`**${FLAGS}`, async route => {
      if (route.request().method() === 'GET') {
        await holdReload;
        return route.continue();
      }
      const saved = await route.fetch();
      await hold;
      expect(saved.ok()).toBe(true);
      // The write reached the isolated server but the browser cannot confirm it.
      return route.fulfill({ status: 503, json: { error: 'synthetic response failure' } });
    });
    const beforeSave = flagMethods();
    await keeper.focus();
    await keeper.press('Space');
    await expect(keeper).toHaveAttribute('aria-busy', 'true');
    await expect(keeper).toHaveAccessibleDescription('Saving…');
    await expect(backup).toHaveAttribute('aria-busy', 'false');
    await expect(backup).toBeChecked();
    await expect(keeper).not.toBeChecked();
    await capture(page, info, 'experimental-390-keeper-saving.png', '#experimental-features-section');
    release();
    await expect(keeperStatus).toHaveText('Couldn’t confirm the change. Reload to check.');
    await expect(keeper).toHaveAccessibleDescription('Couldn’t confirm the change. Reload to check.');
    await expect(keeperStatus).toHaveAttribute('data-state', 'error');
    await expect(keeper).toBeDisabled();
    await expect(keeper).toBeFocused();
    await expect(backupStatus).toHaveAttribute('data-state', 'on');
    await expect(backup).toBeChecked();
    await expect(backup).toBeEnabled();
    await expect(card.getByRole('button')).toHaveCount(0);
    await expect(page.locator('#keeper-ai-settings-section')).toHaveAttribute('hidden', '');
    await expect(page.locator('#data-protection-section')).not.toHaveAttribute('hidden', '');
    await capture(page, info, 'experimental-390-keeper-unconfirmed.png', '#experimental-features-section');
    expect(flagMethods()).toEqual([...beforeSave, 'PUT']);
    // The PUT reached the real isolated store. Checking through the request context
    // does not change what the browser still correctly shows as unconfirmed.
    const committed = await page.request.get(FLAGS);
    expect(committed.ok()).toBe(true);
    expect(await committed.json()).toEqual({ features: { keeper_ai: true, blue_whale: true } });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    for (const status of [keeperStatus, backupStatus]) await expect(status).toHaveText('Checking saved setting…');
    await expect(keeper).toHaveAccessibleDescription('Checking saved setting…');
    await expect(keeper).toBeDisabled();
    await expect(backup).toBeDisabled();
    await expect(page.locator('#keeper-ai-settings-section')).toHaveAttribute('hidden', '');
    await expect(page.locator('#data-protection-section')).toHaveAttribute('hidden', '');
    await capture(page, info, 'experimental-390-reload-checking.png', '#experimental-features-section');
    releaseReload();
    await expectPair(page, true, true);
    await capture(page, info, 'experimental-390-reload-settled.png', '#experimental-features-section');
    expect(flagMethods()).toEqual([...beforeSave, 'PUT', 'GET']);
    expect(requests.filter(request => pathOf(request) === FLAGS && request.method() === 'PUT').map(request => request.postDataJSON())).toEqual([
      { feature: 'blue_whale', enabled: true }, { feature: 'keeper_ai', enabled: true }
    ]);
  } finally {
    release?.();
    releaseReload?.();
    await cleanup();
  }
});

test('Foreground events pause both features and coalesce behind a held real PUT', async ({}, info) => {
  const { page, cleanup, requests } = await prepareExperimentalPage(info, { width: 390, height: 844 });
  let releaseWrite, releaseRead;
  let writeSaved = false;
  try {
    await open(page, SETTINGS);
    const { keeper, backup } = getSwitches(page);
    await expectPair(page, false, false);
    await backup.click();
    await expectPair(page, false, true);

    const heldWrite = new Promise(resolve => { releaseWrite = resolve; });
    const heldRead = new Promise(resolve => { releaseRead = resolve; });
    await page.route(`**${FLAGS}`, async route => {
      if (route.request().method() === 'GET') {
        await heldRead;
        return route.continue();
      }
      const saved = await route.fetch();
      writeSaved = saved.ok();
      await heldWrite;
      return route.fulfill({ response: saved });
    });
    const flagReads = () => requests.filter(request => pathOf(request) === FLAGS && request.method() === 'GET');
    const before = flagReads().length;
    await keeper.press('Space');
    await expect(keeper).toHaveAttribute('aria-busy', 'true');
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(page.locator('#experimental-blue-whale-status')).toHaveText('Checking saved setting…');
    await expect(page.locator('#data-protection-section')).toHaveAttribute('hidden', '');
    expect(flagReads()).toHaveLength(before);

    // A different page has since turned the sibling off. The pending PUT's full response
    // cannot reopen either surface; only the queued, authenticated check can paint.
    await expect.poll(() => writeSaved).toBe(true);
    const external = await page.request.put(FLAGS, { data: { feature: 'blue_whale', enabled: false } });
    expect(external.ok()).toBe(true);
    releaseWrite();
    await expect.poll(() => flagReads().length).toBe(before + 1);
    await expect(page.locator('#experimental-keeper-ai-status')).toHaveText('Checking saved setting…');
    await expect(page.locator('#keeper-ai-settings-section')).toHaveAttribute('hidden', '');
    await expect(page.locator('#data-protection-section')).toHaveAttribute('hidden', '');
    releaseRead();
    await expectPair(page, true, false);
    expect(flagReads()).toHaveLength(before + 1);
  } finally {
    releaseWrite?.();
    releaseRead?.();
    await cleanup();
  }
});
