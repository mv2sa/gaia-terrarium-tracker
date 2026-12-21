'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { expect, test, spawnWorkerServer, stopWorkerServer } = require('./smoke-server-fixture');
const { createSmokePage, seedDownloadWorkspace, seedTrendsWorkspace } = require('./trends-loading-helpers');
const { readZipEntryBuffer, listZipEntries } = require('../../lib/archive-helper');

const resident = {
  name: 'Fern', species: 'Synthetic species', gender: 'female', gender_confirmed: true,
  origin: 'Synthetic origin', dob: '2024-07-08', dob_confirmed: true, diet: ['Item A', 'Item B']
};
const sheet = 'Synthetic care sheet';
const backupSettings = '/?tab=tab-settings&settings=data-support&section=data-protection-section';

function seedMatchingResidents(notesDir) {
  seedDownloadWorkspace();
  const baseline = id => path.join(notesDir, id, 'enclosure_baseline.json');
  // Identical bytes deliberately give the two enclosures both the same resident ID and
  // the same revision. Neither can stand in for the enclosure that opened the dialog.
  const original = fs.readFileSync(baseline('smoke-enclosure'));
  fs.writeFileSync(baseline('second'), original, { flag: 'wx' });
  fs.copyFileSync(path.join(notesDir, 'smoke-enclosure/config.json'), path.join(notesDir, 'second/config.json'));
  return { original, baseline, id: JSON.parse(original).primary_resident_id };
}

async function openResidentArchive(page, id) {
  await expect(page.locator('#btn-save-baseline')).toBeEnabled();
  await page.locator(`#resident-roster [data-resident-id="${id}"] .resident-archive`).click();
  await expect(page.locator('#resident-lifecycle-modal')).toBeVisible();
  await page.locator('#lifecycle-archive-reason').selectOption('other');
}

test('retapping active Settings and cancelling an exit keep resident edits without reloading', async ({ smokeServer }, info) => {
  const { original, baseline } = seedMatchingResidents(smokeServer.notesDir);
  const { page, cleanup } = await createSmokePage(test, info, { reducedMotion: 'reduce' });
  try {
    await page.goto('/?terrarium=smoke-enclosure&tab=tab-settings&settings=residents-care');
    await expect(page.locator('#btn-save-baseline')).toBeEnabled();
    const name = page.locator('#resident-roster [data-resident-field="name"]').first();
    await name.fill('Kept name');
    let reads = 0;
    await page.route('**/api/baseline?**', route => { reads++; return route.abort(); });
    await page.locator('.tab-btn[data-tab="tab-settings"]').click();
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    await expect(name).toHaveValue('Kept name');
    expect(reads).toBe(0);
    await page.locator('.tab-btn[data-tab="tab-timeline"]').click();
    await expect(page.locator('#system-dialog-modal')).toContainText('Discard unsaved Settings changes?');
    await page.locator('#system-dialog-cancel').click();
    await expect(name).toHaveValue('Kept name');
    expect(reads).toBe(0);
    expect(fs.readFileSync(baseline('smoke-enclosure'))).toEqual(original);
  } finally { await cleanup(); }
});

test('Archive cannot follow Back or Forward between matching residents', async ({ smokeServer }, info) => {
  const { original, baseline, id } = seedMatchingResidents(smokeServer.notesDir);
  const { page, cleanup } = await createSmokePage(test, info, { reducedMotion: 'reduce' });
  const writes = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/residents/') && request.method() === 'POST') writes.push(url.searchParams.get('terrarium'));
  });
  try {
    await page.goto('/?terrarium=smoke-enclosure&tab=tab-settings&settings=residents-care');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await page.locator('#terrarium-picker-trigger').click();
    await page.locator('#terrarium-picker-option-second').click();
    await expect(page.locator('#terrarium-logo-name')).toHaveText('Second');
    const dialog = page.locator('#resident-lifecycle-modal');
    for (const [direction, destination] of [['goBack', 'smoke-enclosure'], ['goForward', 'second']]) {
      await openResidentArchive(page, id);
      const read = page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname === '/api/baseline' && url.searchParams.get('terrarium') === destination && response.request().method() === 'GET';
      });
      await page[direction]();
      expect((await read).status()).toBe(200);
      await expect(page.locator('#btn-save-baseline')).toBeEnabled();
      await expect(page.locator('#terrarium-switcher')).toHaveValue(destination);
      // Exercise the old action as well as checking its visibility: a late event must not
      // submit the new enclosure's matching resident and revision.
      await page.locator('#resident-lifecycle-modal-submit').evaluate(button => button.click());
      await expect(dialog).toBeHidden();
      expect(writes).toEqual([]);
      for (const zone of ['smoke-enclosure', 'second']) expect(fs.readFileSync(baseline(zone)).equals(original)).toBe(true);
    }
    await openResidentArchive(page, id);
    const result = await submit(page, '#resident-lifecycle-modal-submit', `/api/residents/${id}/archive`);
    expect(result.status()).toBe(200);
    expect(writes).toEqual(['second']);
    expect(fs.readFileSync(baseline('smoke-enclosure')).equals(original)).toBe(true);
    expect(JSON.parse(fs.readFileSync(baseline('second'))).residents[0].active).toBe(false);
  } finally { await cleanup(); }
});

test('a delayed then failed roster read cannot expose archived actions from the previous enclosure', async ({ smokeServer }, info) => {
  const { original, baseline, id } = seedMatchingResidents(smokeServer.notesDir);
  const { page, cleanup } = await createSmokePage(test, info, { reducedMotion: 'reduce' });
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  try {
    await page.goto('/?terrarium=smoke-enclosure&tab=tab-settings&settings=residents-care');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await openResidentArchive(page, id);
    const result = await submit(page, '#resident-lifecycle-modal-submit', `/api/residents/${id}/archive`);
    expect(result.status()).toBe(200);
    const archived = page.locator('#resident-roster-archived .resident-card');
    await expect(archived.locator('.resident-reactivate')).toBeVisible();
    const second = url => url.pathname === '/api/baseline' && url.searchParams.get('terrarium') === 'second';
    await page.route(second, async route => {
      await blocked;
      await route.fulfill({ status: 503, json: { outcome: 'unavailable', data: null, code: 'RESIDENT_CONTEXT_UNAVAILABLE' } });
    }, { times: 1 });
    const reading = page.waitForRequest(request => second(new URL(request.url())));
    await page.locator('#terrarium-picker-trigger').click();
    await page.locator('#terrarium-picker-option-second').click();
    await reading;
    await expect(page.locator('#terrarium-logo-name')).toHaveText('Second');
    expect.soft(await archived.count(), 'stale actions while the roster is loading').toBe(0);
    release();
    const retry = page.locator('#resident-roster').getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    await expect(page.locator('#btn-save-baseline')).toBeDisabled();
    expect.soft(await archived.count(), 'stale actions after a failed read').toBe(0);
    await retry.click();
    await expect(page.locator('#btn-save-baseline')).toBeEnabled();
    await expect(page.locator(`#resident-roster [data-resident-id="${id}"] .resident-archive`)).toBeVisible();
    await expect(archived).toHaveCount(0);
    expect(fs.readFileSync(baseline('second')).equals(original)).toBe(true);
  } finally { release(); await cleanup(); }
});

test('Archive with Leaving now off requires a historical date before writing', async ({ smokeServer }, info) => {
  const { original, baseline, id } = seedMatchingResidents(smokeServer.notesDir);
  const { page, cleanup } = await createSmokePage(test, info, { reducedMotion: 'reduce', viewport: { width: 390, height: 844 } });
  const writes = [];
  const endpoint = `/api/residents/${id}/archive`;
  page.on('request', request => {
    if (new URL(request.url()).pathname === endpoint && request.method() === 'POST') writes.push(request.postDataJSON().departure_date);
  });
  try {
    await page.goto('/?terrarium=smoke-enclosure&tab=tab-settings&settings=residents-care');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await openResidentArchive(page, id);
    await page.locator('#lifecycle-archive-now').uncheck();
    const date = page.locator('#lifecycle-archive-date');
    await expect(date).toHaveValue('');
    await page.locator('#resident-lifecycle-modal-submit').click();
    await expect(date).toBeFocused();
    expect(writes).toEqual([]);
    expect(fs.readFileSync(baseline('smoke-enclosure')).equals(original)).toBe(true);
    await date.fill('2024-02-29');
    expect((await submit(page, '#resident-lifecycle-modal-submit', endpoint)).status()).toBe(200);
    expect(writes).toEqual(['2024-02-29']);
    expect(JSON.parse(fs.readFileSync(baseline('smoke-enclosure'))).residents[0].departure_date).toBe('2024-02-29');
  } finally { await cleanup(); }
});

async function submit(page, selector, endpoint) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === endpoint),
    page.locator(selector).click()
  ]);
  await response.finished();
  return response;
}

async function createEnclosure(page) {
  await page.goto('/?tab=tab-settings&settings=setup-hardware&section=manage-terrariums-section');
  await page.locator('#btn-open-onboarding').click();
  await page.locator('#ob-name').fill('North habitat');
  await page.locator('#onboarding-next').click();
  await page.locator('#ob-species').fill(resident.species);
  await page.locator('#ob-resident').fill(resident.name);
  await page.locator('#ob-gender').selectOption(resident.gender);
  await page.locator('#ob-gender-confirmed').check();
  await page.locator('#ob-origin').fill(resident.origin);
  await page.locator('#ob-dob').fill(resident.dob);
  await page.locator('#ob-dob-confirmed').check();
  await page.locator('#ob-diet').fill(resident.diet.join('\n'));
  await page.locator('#onboarding-next').click();
  await page.locator('#ob-care-sheet-file').setInputFiles({
    name: 'care.txt', mimeType: 'text/plain', buffer: Buffer.from(sheet)
  });
  await expect(page.locator('#ob-care-sheet')).toHaveValue(sheet);
  const response = await submit(page, '#onboarding-create', '/api/terrariums');
  expect(response.status()).toBe(201);
  const { created } = await response.json();
  expect(created).toBeTruthy();
  await expect(page.locator('#onboarding-overlay')).toBeHidden();
  return created;
}

async function editInTwoTabs(page, id) {
  const other = await page.context().newPage();
  await Promise.all([page, other].map(async tab => {
    await tab.goto(`/?terrarium=${id}&tab=tab-settings&settings=environmental-setup`);
    await expect(tab.locator('#app-loading-splash')).toBeHidden();
    await expect(tab.locator('#btn-save-baseline')).toBeEnabled();
  }));
  await page.locator('#enc-door').fill('Hinged');
  await other.locator('#enc-door').fill('Sliding');
  expect((await submit(page, '#btn-save-baseline', '/api/baseline')).status()).toBe(200);
  const stale = await submit(other, '#btn-save-baseline', '/api/baseline');
  expect.soft(stale.status()).toBe(409);
  await expect(other.locator('#enc-door')).toHaveValue('Sliding');
  await other.close();
}

async function uploadPhoto(page, id, source) {
  await page.goto(`/?terrarium=${id}&tab=tab-timeline`);
  await expect(page.locator('#timeline-upload-dropzone')).toBeVisible();
  const bytes = fs.readFileSync(path.join(__dirname, '../../public/demo/arcadia/media/arcadia-overview-night.jpg'));
  const [uploaded] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/upload' && r.request().method() === 'POST'),
    page.locator('#file-input').setInputFiles({ name: 'sample.jpg', mimeType: 'image/jpeg', buffer: bytes })
  ]);
  expect(uploaded.status()).toBe(200);
  expect(new URL(uploaded.url()).searchParams.get('terrarium')).toBe(id);
  const photos = fs.readdirSync(path.join(source, 'photos')).filter(name => name.startsWith('uploaded_'));
  expect(photos).toHaveLength(1);
  expect(fs.readFileSync(path.join(source, 'photos', photos[0])).equals(bytes)).toBe(true);
  return { name: `photos/${photos[0]}`, bytes };
}

async function setBackupFeature(page, baseURL, enabled) {
  const response = await page.request.put(`${baseURL}/api/experimental-features`, {
    data: { feature: 'blue_whale', enabled }
  });
  expect(response.ok()).toBe(true);
}

async function openBackup(page, baseURL) {
  await setBackupFeature(page, baseURL, true);
  await page.goto(baseURL + backupSettings);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
}

async function download(page, id, files) {
  await page.locator('[data-backup-terrarium="smoke-enclosure"]').uncheck();
  await expect(page.locator(`[data-backup-terrarium="${id}"]`)).toBeChecked();
  const [archive] = await Promise.all([page.waitForEvent('download'), page.locator('#btn-download-backup').click()]);
  const zip = fs.readFileSync(await archive.path());
  const manifest = JSON.parse(await readZipEntryBuffer(zip, 'backup-manifest.json'));
  expect(manifest.selection.terrariums).toEqual([id]);
  expect((await listZipEntries(zip)).some(entry => entry.name.startsWith('notes/smoke-enclosure/'))).toBe(false);
  for (const { name, bytes } of files) {
    expect((await readZipEntryBuffer(zip, `notes/${id}/${name}`)).equals(bytes), name).toBe(true);
  }
  return zip;
}

test('an altered ZIP with the original response headers never reaches the download link', async ({ smokeServer }, info) => {
  seedTrendsWorkspace();
  const { page, cleanup } = await createSmokePage(test, info, { reducedMotion: 'reduce' });
  const { features } = await (await page.request.get('/api/experimental-features')).json();
  const downloads = [];
  page.on('download', file => downloads.push(file));
  try {
    await openBackup(page, smokeServer.baseURL);
    for (const kind of ['same length', 'truncated']) {
      const url = /\/api\/backup\/export\/jobs\/[^/]+\/download(?:\?|$)/;
      const changeBody = async route => {
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        expect(response.headers()['x-backup-sha256']).toMatch(/^[a-f0-9]{64}$/);
        const original = await response.body();
        const altered = Buffer.from(original);
        altered[0] ^= 1;
        await route.fulfill({ response, body: kind === 'truncated' ? original.subarray(0, -1) : altered });
      };
      await page.route(url, changeBody);
      await page.locator('#btn-download-backup').click();
      await expect(page.locator('#backup-export-progress')).toContainText('could not be verified');
      await expect(page.locator('#btn-download-backup')).toBeEnabled();
      await page.unroute(url, changeBody);
      expect(downloads).toHaveLength(0);
    }
    const [file] = await Promise.all([page.waitForEvent('download'), page.locator('#btn-download-backup').click()]);
    expect(await listZipEntries(fs.readFileSync(await file.path()))).toContainEqual(expect.objectContaining({ name: 'backup-manifest.json' }));
    expect(downloads).toHaveLength(1);
  } finally {
    try { if (!features.blue_whale) await setBackupFeature(page, smokeServer.baseURL, false); }
    finally { await cleanup(); }
  }
});

async function restore(page, zip) {
  await page.locator('#restore-archive-file').setInputFiles({ name: 'habitat.zip', mimeType: 'application/zip', buffer: zip });
  await expect(page.locator('#restore-mode')).toHaveValue('additive');
  const [review] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/preview')),
    page.locator('#btn-restore-dry-run').click()
  ]);
  const { review_id: reviewId } = await review.json();
  expect(reviewId).toMatch(/^[a-f0-9]{64}$/);
  const editor = page.locator('#baseline-form');
  const pointer = () => page.evaluate(() => localStorage.getItem('terrarium_selective_restore_job_v2'));
  let failRead;
  const delayed = new Promise(resolve => { failRead = resolve; });
  const intercept = async route => {
    await delayed;
    await route.fulfill({ status: 503, json: { error: 'Synthetic baseline read failure' } });
  };
  await page.route('**/api/baseline?*', intercept);
  const reloadStarted = page.waitForRequest(r => r.method() === 'GET' && new URL(r.url()).pathname === '/api/baseline');
  const applyCount = [];
  page.on('request', r => { if (new URL(r.url()).pathname.endsWith('/apply')) applyCount.push(r); });
  await page.locator('#btn-restore-apply').click();
  const [result] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/apply')),
    page.locator('#system-dialog-confirm').click()
  ]);
  expect(result.status()).toBe(200);
  expect(result.request().headers()['x-restore-review']).toBe(reviewId);
  await result.finished();
  try {
    await reloadStarted;
    await expect(editor).toHaveAttribute('inert', '');
    expect(await pointer()).not.toBeNull();
  } finally { failRead(); }
  await expect(page.locator('#restore-preview-output')).toContainText('workspace could not reload');
  await expect(editor).toHaveAttribute('inert', '');
  expect(await pointer()).not.toBeNull();
  await page.unroute('**/api/baseline?*', intercept);
  const refresh = page.locator('#btn-staged-restore-refresh');
  for (const endpoint of ['terrariums', 'config']) {
    const match = url => url.pathname === `/api/${endpoint}`;
    const offline = route => route.fulfill({ status: 503, json: { error: 'Synthetic reload failure' } });
    await page.route(match, offline);
    const failedRead = page.waitForResponse(response => match(new URL(response.url())) && response.status() === 503);
    await refresh.click();
    await failedRead;
    await expect(refresh).toBeEnabled();
    await expect(editor).toHaveAttribute('inert', '');
    expect(await pointer()).not.toBeNull();
    await page.unroute(match, offline);
  }
  await refresh.click();
  await expect.poll(pointer).toBeNull();
  await expect(editor).not.toHaveAttribute('inert', '');
  expect(applyCount).toHaveLength(1);
  await page.locator('#settings-subpage-chip-environmental-setup').click();
  await page.locator('#enc-door').fill('Post-restore draft');
  await expect(page.locator('#settings-dirty-status')).toBeVisible();
}

test('excluding uploads keeps reference photos, and neither restore mode can erase a later note',
  async ({ smokeServer }, info) => {
    seedTrendsWorkspace();
    const { page, cleanup } = await createSmokePage(test, info, { viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const id = 'smoke-enclosure';
    const source = path.join(smokeServer.notesDir, id);
    const date = '2026-05-04';
    const log = `observations/${date}-observations.jsonl`;
    const ref = 'residents/trends-resident/profile.jpg';
    const photo = fs.readFileSync(path.join(__dirname, '../../public/demo/arcadia/media/arcadia-overview-night.jpg'));
    fs.mkdirSync(path.dirname(path.join(source, ref)), { recursive: true });
    fs.writeFileSync(path.join(source, ref), photo);
    fs.writeFileSync(path.join(source, 'photos', 'not-selected.jpg'), photo);
    const addNote = async note => {
      const res = await page.request.post(`/api/caretaker-note?terrarium=${id}`, { data: { date, note } });
      expect(res.ok()).toBe(true);
    };
    const applies = [];
    page.on('request', r => { if (new URL(r.url()).pathname.endsWith('/apply')) applies.push(r); });
    const { features } = await (await page.request.get('/api/experimental-features')).json();
    try {
      await addNote('In archive');
      const archived = fs.readFileSync(path.join(source, log));
      await openBackup(page, smokeServer.baseURL);
      await page.locator('#backup-category-uploads').uncheck();
      const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#btn-download-backup').click()]);
      const zip = fs.readFileSync(await download.path());
      expect((await listZipEntries(zip)).some(entry => entry.name.startsWith(`notes/${id}/photos/`))).toBe(false);
      expect((await readZipEntryBuffer(zip, `notes/${id}/${ref}`)).equals(photo)).toBe(true);
      expect(await readZipEntryBuffer(zip, `notes/${id}/${log}`)).toEqual(archived);
      await addNote('Local entry after export');
      const newer = fs.readFileSync(path.join(source, log));
      expect(newer.toString()).toContain('Local entry after export');
      await page.locator('#restore-archive-file').setInputFiles({ name: 'old.zip', mimeType: 'application/zip', buffer: zip });
      await page.locator('#btn-restore-dry-run').click();
      const section = page.locator('#data-protection-section');
      await expect(section).toContainText(`notes/${id}/${log}`);
      await expect(section).toContainText('Extra local entries');
      await expect(page.locator('#btn-restore-apply')).toBeDisabled();
      await page.locator('#restore-mode').selectOption('overwrite');
      await expect(page.locator('#staged-restore-recovery')).toContainText('Neither mode');
      await expect(page.locator('#btn-restore-apply')).toBeDisabled();
      await page.locator('#btn-staged-restore-cancel').click();
      await page.locator('#system-dialog-confirm').click();
      await expect(page.locator('#restore-archive-file')).toBeEnabled();
      expect(applies).toHaveLength(0);
      expect(fs.readFileSync(path.join(source, log))).toEqual(newer);
    } finally {
      try { if (!features.blue_whale) await setBackupFeature(page, smokeServer.baseURL, false); }
      finally { await cleanup(); }
    }
  });

test('new resident, competing edits, raw log and photo survive a selective restore to another installation',
  async ({ smokeServer }, info) => {
    seedTrendsWorkspace();
    const { page, cleanup } = await createSmokePage(test, info, { reducedMotion: 'reduce' });
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-roundtrip-'));
    const notesDir = path.join(workspaceDir, 'notes');
    let target, originalFeatures;
    try {
      originalFeatures = (await (await page.request.get('/api/experimental-features')).json()).features;
      const id = await createEnclosure(page);
      const source = path.join(smokeServer.notesDir, id);
      await editInTwoTabs(page, id);
      const photo = await uploadPhoto(page, id, source);
      const log = { name: 'observations/2026-05-04-observations.jsonl', bytes: Buffer.concat([
        Buffer.from('{"timestamp":"2026-05-04T12:00:00Z","resident_sighted":false}\r\n\r\n{unparsed}\r\n'),
        Buffer.from([0xff, 0x0a])
      ]) };
      fs.mkdirSync(path.join(source, 'observations'), { recursive: true });
      fs.writeFileSync(path.join(source, log.name), log.bytes, { flag: 'wx' });
      const baseline = fs.readFileSync(path.join(source, 'enclosure_baseline.json'));
      const files = [photo, log, { name: 'enclosure_baseline.json', bytes: baseline }];
      await openBackup(page, smokeServer.baseURL);
      const zip = await download(page, id, files);
      target = await spawnWorkerServer({ workspaceDir, notesDir, timelapseDir: path.join(workspaceDir, 'timelapse') });
      // Create the target's own enclosure through the normal empty-installation publication path.
      const existing = await page.request.post(`${target.baseURL}/api/terrariums`, {
        data: { name: 'Smoke enclosure', species: 'Local species', resident: 'Local resident', theme: 'tropical' }
      });
      expect(existing.status()).toBe(201);
      expect((await existing.json()).created).toBe('smoke-enclosure');
      const sentinel = path.join(notesDir, 'smoke-enclosure', 'enclosure_baseline.json');
      const untouched = fs.readFileSync(sentinel);
      await openBackup(page, target.baseURL);
      await restore(page, zip);
      for (const { name, bytes } of files) {
        expect(fs.readFileSync(path.join(notesDir, id, name)).equals(bytes), name).toBe(true);
      }
      expect(fs.readFileSync(sentinel).equals(untouched)).toBe(true);
      const loaded = await page.request.get(`${target.baseURL}/api/baseline?terrarium=${id}`);
      expect(loaded.status()).toBe(200);
      const { data } = await loaded.json();
      expect.soft(data.enclosure.door).toBe('Hinged');
      expect.soft(data.residents).toEqual([expect.objectContaining(resident)]);
      expect(data.care_profiles.find(profile => profile.id === data.residents[0].care_profile_id)?.care_sheet).toBe(sheet);
    } finally {
      try {
        if (originalFeatures?.blue_whale === false) await setBackupFeature(page, smokeServer.baseURL, false);
      } finally {
        await cleanup();
        if (target) await stopWorkerServer(target.child, workspaceDir, target.serverPid);
        else fs.rmSync(workspaceDir, { recursive: true, force: true });
      }
    }
  });
