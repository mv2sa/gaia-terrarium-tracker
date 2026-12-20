const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { startWeightFixture } = require('./ex04-fixture');

let fixture, context, page, contextEpoch;
const terrarium = 'weight-habitat', date = '2026-01-03';
test.beforeEach(async ({ browser }) => {
  fixture = await startWeightFixture({ sensorMap: true }); context = await browser.newContext({ baseURL: fixture.baseURL });
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await context.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
  await context.request.get('/api/auth/status'); const password = 'synthetic-composed-password';
  expect((await context.request.post('/api/auth/setup', { data: { setupToken: await fixture.command('token'), username: 'DayNotesOwner', email: 'day-notes-owner@example.test', password, confirmPassword: password } })).status()).toBe(200);
  contextEpoch = (await (await context.request.get(`/api/resident-notes?terrarium=${terrarium}&date=${date}`)).json()).context_epoch;
  expect(contextEpoch).toMatch(/^[a-f0-9]{64}$/);
  page = await context.newPage();
});
test.afterEach(async () => { try { await context?.close(); } finally { await fixture?.stop(); } });
async function saveResident(revision = false) {
  const pending = page.waitForResponse(response => response.url().includes('/api/resident-notes') && response.request().method() === 'POST');
  await page.locator('#btn-save-note').click();
  if (revision) await page.getByRole('button', { name: 'Update note', exact: true }).click();
  const saved = await pending; expect(saved.status(), await saved.text()).toBe(201);
  await expect(page.locator('#caretaker-modal')).toBeHidden();
  await expect(page.locator('#toast-container')).toContainText('Note saved for Fern.');
  return saved.request().postDataJSON();
}

test('a stale Timeline action cannot open or edit a replacement recipient’s notes', async () => {
  const url = `/api/resident-notes?terrarium=${terrarium}&resident_id=fern`;
  const save = (note, epoch) => context.request.post(url, { data: { operation_id: randomUUID(), context_epoch: epoch, date, note } });
  expect((await save('Before the change', contextEpoch)).status()).toBe(201);
  await page.goto(`/?tab=tab-timeline&terrarium=${terrarium}&date=${date}`);
  const action = page.getByRole('button', { name: 'View all notes for Fern', exact: true });
  await expect(action).toBeVisible();
  // The visible item still names Fern and her original history. A second client
  // changes the authority without changing either ID or the date's eligibility.
  const changed = await context.request.post(`/api/residents/fern/archive?terrarium=${terrarium}`, { data: {
    operation_id: randomUUID(), expected_context_epoch: contextEpoch, reason: 'rehomed', departure_date: '2026-01-04'
  } });
  expect(changed.status()).toBe(200);
  const fresh = (await changed.json()).context_epoch;
  expect((await save('Private replacement history', fresh)).status()).toBe(201);
  const writes = [];
  page.on('request', r => { if (r.url().includes('/api/resident-notes') && r.method() === 'POST') writes.push(r); });
  for (let attempt = 0; attempt < 2; attempt++) {
    await action.click();
    await expect(page.locator('#notes-load-status')).toContainText('Refresh Timeline');
    await expect(page.locator('#notes-records')).toBeEmpty();
    await expect(page.locator('#notes-add')).toBeDisabled();
    await expect(page.locator('#resident-notes-modal')).not.toContainText('Private replacement history');
    await page.locator('.weight-dialog-footer [data-notes-close]').click();
    await expect(page.getByRole('button', { name: 'Refresh Timeline', exact: true })).toBeFocused();
  }
  expect(writes).toHaveLength(0);
  await page.locator('[data-timeline-refresh]').click();
  await page.getByRole('button', { name: 'View all notes for Fern (archived)', exact: true }).first().click();
  await expect(page.locator('#notes-records')).toContainText('Private replacement history');
  await expect(page.locator('#notes-add')).toBeEnabled();
});

for (const kind of ['weight', 'length']) {
  async function openMeasurement() {
    await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`);
    await page.getByRole('button', { name: 'Measurements for Fern', exact: true }).click();
    await expect(page.locator('#weight-save')).toBeEnabled();
    if (kind === 'length') await page.locator('#length-tab').click();
    const field = id => page.locator(`#${kind}-${id}`);
    await expect(field('save')).toBeEnabled();
    if (kind === 'length') await field('type').selectOption('total');
    return field;
  }
  async function archiveResident() {
    const result = await context.request.post(`/api/residents/fern/archive?terrarium=${terrarium}`, { data: {
      operation_id: randomUUID(), expected_context_epoch: contextEpoch, reason: 'rehomed', departure_date: '2026-01-04'
    } });
    expect(result.status()).toBe(200);
  }
  test(`Retry date keeps keyboard focus in ${kind} after another failure and an empty lookup`, async () => {
    const field = await openMeasurement();
    const retry = page.getByRole('button', { name: 'Retry date', exact: true });
    const lookups = [];
    await page.route(`**/api/resident-${kind}s?**`, route => {
      const request = route.request();
      lookups.push([request.method(), new URL(request.url()).searchParams.get('measured_date')]);
      if (lookups.length > 2) return route.continue();
      return route.fulfill({ status: 503, json: { error: `Lookup failed ${lookups.length}` } });
    });
    const selected = await field('measured').inputValue();
    await field('value').fill('41.25');
    await field('save').click();
    await expect(field('date-status')).toHaveText('Lookup failed 1');
    // Some engines defer blur on disable. Check the handoff itself as well as final focus.
    await retry.evaluate(button => {
      button.addEventListener('blur', () => { button.dataset.disabledAtBlur = String(button.disabled); });
    });
    await retry.press('Enter');
    await expect(field('date-status')).toHaveText('Lookup failed 2');
    await expect(field('measured')).toBeFocused();
    expect(await retry.getAttribute('data-disabled-at-blur')).toBe('false');
    await retry.press('Space');
    await expect(field('save')).toBeEnabled();
    await expect(retry).toBeHidden();
    await expect(field('measured')).toBeFocused();
    await expect(field('value')).toHaveValue('41.25');
    expect(lookups).toEqual([['GET', selected], ['GET', selected], ['GET', selected]]);
  });
  test(`a lost ${kind} receipt stays unconfirmed when the retry encounters a changed roster`, async () => {
    const field = await openMeasurement();
    const writes = [];
    await page.route(`**/api/resident-${kind}s?**`, async route => {
      if (route.request().method() !== 'POST') return route.continue();
      writes.push(route.request().postData());
      if (writes.length > 1) return route.continue();
      const committed = await route.fetch();
      expect(committed.status()).toBe(201);
      await route.abort('failed');
    });
    await field('measured').fill(date);
    await field('value').fill('007.200'); await field('note').fill('One entry');
    await field('save').click(); await expect(field('save')).toHaveText(`Retry same ${kind}`);
    await archiveResident();
    const next = page.waitForResponse(r => r.url().includes(`/api/resident-${kind}s?`) && r.request().method() === 'POST');
    await field('save').click();
    const retry = await next;
    expect(retry.status()).toBe(409);
    expect((await retry.json()).code).toBe(`${kind.toUpperCase()}_EPOCH_CONFLICT`);
    expect(writes).toHaveLength(2); expect(writes[1]).toBe(writes[0]);
    const history = await context.request.get(`/api/resident-${kind}s?terrarium=${terrarium}&resident_id=fern${kind === 'length' ? '&series=total' : ''}`);
    expect((await history.json()).records.map(row => row.record_id)).toEqual([JSON.parse(writes[0]).operation_id]);
    await expect(field('save')).toBeDisabled();
    await expect(field('save')).toHaveText('Save unconfirmed');
    await expect(field('save-status')).toContainText(/may already be saved.*check.*history before/i);
    await expect(page.locator('#resident-weight-modal')).not.toContainText(/not saved|unsaved (weight|length) changes/i);
    await expect(field('value')).toHaveValue('007.200'); await expect(field('note')).toHaveValue('One entry');
    await page.locator('.weight-dialog-footer [data-weight-close]').click();
    await expect(page.locator('#system-dialog-modal')).toContainText('may already be saved');
    await page.locator('#system-dialog-cancel').click(); await expect(field('save')).toBeDisabled();
    expect(writes).toHaveLength(2);
  });
  test(`stale ${kind} exports refuse changed occupancy and the draft remains keyboard-copyable`, async () => {
    const field = await openMeasurement();
    await field('value').fill('007.200'); await field('note').fill('Keep this draft');
    await archiveResident();
    for (const format of ['json', 'csv']) {
      const href = await field(`export-${format}`).getAttribute('href');
      expect(new URL(href, fixture.baseURL).searchParams.get('context_epoch')).toBe(contextEpoch);
      const download = await context.request.get(href);
      expect(download.status()).toBe(409);
      expect(download.headers()['content-disposition']).toBeUndefined();
    }
    const posts = [];
    page.on('request', req => { if (req.method() === 'POST' && req.url().includes(`/api/resident-${kind}s`)) posts.push(req); });
    await field('save').click();
    await expect(field('save-status')).toContainText('refresh Settings');
    await expect(field('save')).toBeDisabled();
    await expect(field('save')).toHaveText('Not saved');
    for (const format of ['json', 'csv']) await expect(field(`export-${format}`)).not.toHaveAttribute('href');
    for (const [id, value] of [['value', '007.200'], ['note', 'Keep this draft']]) {
      const input = field(id);
      await input.focus(); await expect(input).toBeFocused(); await expect(input).toHaveAttribute('readonly', '');
      await input.press('Control+a');
      expect(await input.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd))).toBe(value);
    }
    expect(posts).toHaveLength(0);
  });
}

test('a stale day draft remains copyable until explicit discard, then a new draft uses the fresh roster', async () => {
  await page.goto(`/?tab=tab-timeline&terrarium=${terrarium}&date=${date}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('#btn-caretaker-toggle').click();
  const target = page.locator('#caretaker-note-target'), text = page.locator('#txt-caretaker-note');
  await target.selectOption('fern');
  await text.fill('Private day draft');
  const archive = await context.request.post(`/api/residents/fern/archive?terrarium=${terrarium}`, { data: {
    operation_id: randomUUID(), expected_context_epoch: contextEpoch, reason: 'rehomed', departure_date: '2026-01-04'
  } });
  expect(archive.status()).toBe(200);
  const updated = (await archive.json()).context_epoch;
  const pending = page.waitForResponse(res => res.url().includes('/api/resident-notes') && res.request().method() === 'POST');
  await page.locator('#btn-save-note').click();
  const rejected = await pending;
  expect(rejected.request().postDataJSON().context_epoch).toBe(contextEpoch);
  expect(rejected.status()).toBe(409);
  await expect(page.locator('#btn-save-note')).toBeDisabled();
  await expect(text).toHaveValue('Private day draft');
  await expect(text).toHaveAttribute('readonly', '');
  await expect(text).toBeEnabled();
  await page.locator('[data-caretaker-resident-action="discard"]').click();
  await page.locator('#system-dialog-modal').getByRole('button', { name: 'Discard draft' }).click();
  await expect(target).toHaveValue('');
  await expect(target.locator('option[value="fern"]')).toHaveText('Fern (archived)');
  await target.selectOption('fern');
  await expect(text).toHaveValue('');
  await text.fill('New historical note');
  expect((await saveResident()).context_epoch).toBe(updated);
  const history = await (await context.request.get(`/api/resident-notes?terrarium=${terrarium}&resident_id=fern`)).json();
  expect(history.items.map(item => item.note)).toEqual(['New historical note']);
});

for (const [name, width, height] of [['desktop', 1280, 900], ['390', 390, 844], ['320', 320, 760]]) {
  test(`log save, dialog edit and older log draft save all succeed and retain three versions at ${width}`, async ({}, info) => {
    await page.setViewportSize({ width, height }); await page.emulateMedia({ reducedMotion: 'reduce' });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await context.request.post(`/api/caretaker-note?terrarium=${terrarium}`, { data: { date, note: 'General note remains unchanged.' } });
    const general = await (await context.request.get(`/api/caretaker-note?terrarium=${terrarium}&date=${date}`)).json();
    await page.goto(`/?tab=tab-timeline&terrarium=${terrarium}&date=${date}`); await expect(page.locator('#app-loading-splash')).toBeHidden();
    await page.locator('#btn-caretaker-toggle').click(); await expect(page.locator('#caretaker-note-target')).toBeEnabled();
    const controls = await page.locator('#caretaker-modal').evaluate(node => {
      const target = node.querySelector('#caretaker-note-target').getBoundingClientRect(), text = node.querySelector('#txt-caretaker-note').getBoundingClientRect();
      const label = node.querySelector('label[for="caretaker-note-target"]').getBoundingClientRect();
      return { height: target.height, left: [target.left, text.left, label.left], right: [target.right, text.right] };
    });
    expect(controls.height).toBeGreaterThanOrEqual(44); expect(Math.max(...controls.left) - Math.min(...controls.left)).toBeLessThanOrEqual(1);
    expect(Math.max(...controls.right) - Math.min(...controls.right)).toBeLessThanOrEqual(1);
    await expect(page.getByLabel('Note for', { exact: true })).toHaveValue(''); await expect(page.locator('#txt-caretaker-note')).toHaveValue(general.note);
    await expect(page.locator('#caretaker-note-target option[value=""]')).toHaveText('Enclosure');
    await page.locator('#txt-caretaker-note').fill('Unsaved general draft stays separate.');
    await page.locator('#caretaker-note-target').selectOption('fern'); await expect(page.locator('#txt-caretaker-note')).toHaveValue('');
    await page.locator('#txt-caretaker-note').fill('<img onerror="window.notesExecuted=true">\nSynthetic resident note');
    await page.locator('#caretaker-note-target').selectOption(''); await expect(page.locator('#txt-caretaker-note')).toHaveValue('Unsaved general draft stays separate.');
    await page.locator('#caretaker-note-target').selectOption('fern'); await expect(page.locator('#txt-caretaker-note')).toHaveValue('<img onerror="window.notesExecuted=true">\nSynthetic resident note');
    expect(await page.locator('#caretaker-modal').evaluate(node => [node, node.querySelector('.caretaker-modal-card')].every(el => el.scrollWidth <= el.clientWidth))).toBe(true);
    await page.mouse.move(0, 0); await page.screenshot({ path: info.outputPath(`polish-notes-caretaker-${name}.png`), animations: 'disabled' });
    const created = await saveResident(); expect(created).toEqual({ operation_id: expect.any(String), context_epoch: contextEpoch, date, note: '<img onerror="window.notesExecuted=true">\nSynthetic resident note' });
    await page.locator('#btn-caretaker-toggle').click(); await expect(page.locator('#caretaker-note-target')).toBeEnabled();
    await expect(page.locator('#txt-caretaker-note')).toHaveValue(created.note);
    await page.locator('#txt-caretaker-note').fill('Moved the cork perch.\nRecorded the new position.');
    await page.locator('#btn-caretaker-cancel-secondary').click(); await expect(page.locator('#caretaker-modal')).toBeHidden();
    const card = page.locator('.timeline-entry').filter({ has: page.getByRole('heading', { name: 'Resident note · Fern', exact: true }) });
    await expect(card.locator('.evidence-source-label')).toHaveText('Notes');
    await card.getByRole('button', { name: 'View all notes for Fern', exact: true }).click(); await expect(page.locator('#notes-title')).toHaveText('Notes: Fern');
    await expect(page.locator('[data-notes-add]')).toBeVisible(); await expect(page.locator('#notes-editor')).toBeHidden();
    await page.locator('[data-notes-edit]').click(); await expect(page.locator('#notes-text')).toHaveValue(created.note);
    await page.locator('#notes-text').fill('Changed the branch position from Notes.');
    const dialogSave = page.waitForResponse(response => response.url().includes('/revisions?') && response.request().method() === 'POST');
    await page.locator('#notes-save').click(); const dialogResponse = await dialogSave;
    expect(dialogResponse.status(), await dialogResponse.text()).toBe(201);
    expect(dialogResponse.request().postDataJSON()).toEqual({ operation_id: expect.any(String), context_epoch: contextEpoch, note: 'Changed the branch position from Notes.' });
    await expect(page.locator('#notes-save-status')).toHaveText('Note saved.'); await expect(page.locator('#notes-editor-title')).toHaveText('Add note');
    await page.mouse.move(0, 0); await page.screenshot({ path: info.outputPath(`polish-notes-dialog-${name}.png`), animations: 'disabled' });
    await page.locator('.weight-dialog-footer [data-notes-close]').click();
    await page.locator('#btn-caretaker-toggle').click(); await expect(page.locator('#caretaker-note-target')).toBeEnabled();
    await expect(page.locator('#txt-caretaker-note')).toHaveValue('Moved the cork perch.\nRecorded the new position.');
    const revised = await saveResident(true); expect(revised).toEqual({ operation_id: expect.any(String), context_epoch: contextEpoch, note: 'Moved the cork perch.\nRecorded the new position.' });
    await expect(page.locator('#caretaker-current-note, [data-caretaker-resident-action="review"]')).toHaveCount(0);
    const updatedCard = page.locator('.timeline-entry').filter({ has: page.getByRole('heading', { name: 'Resident note · Fern Edited', exact: true }) });
    await expect(updatedCard).toContainText('Moved the cork perch.');
    await updatedCard.getByRole('button', { name: 'View all notes for Fern', exact: true }).click(); await expect(page.locator('#notes-add')).toBeEnabled();
    await page.locator('.notes-versions summary').click(); await expect(page.locator('.notes-revision')).toHaveCount(3);
    await expect(page.locator('.notes-versions')).toContainText(created.note); await expect(page.locator('.notes-versions')).toContainText('Changed the branch position from Notes.');
    await expect(page.locator('.notes-versions')).toContainText(revised.note); await expect(page.locator('.notes-versions')).toContainText('Current version');
    await page.locator('.weight-dialog-footer [data-notes-close]').click();
    await page.locator('#btn-caretaker-toggle').click(); await expect(page.locator('#caretaker-note-target')).toBeEnabled(); await page.locator('#caretaker-note-target').selectOption('');
    await expect(page.locator('#txt-caretaker-note')).toHaveValue('Unsaved general draft stays separate.'); await page.locator('#btn-caretaker-cancel-secondary').click();
    await expect(page.locator('#system-dialog-modal')).toBeHidden(); await expect(page.locator('#caretaker-modal')).toBeHidden();
    expect(await (await context.request.get(`/api/caretaker-note?terrarium=${terrarium}&date=${date}`)).json()).toEqual(general);
    expect(await page.evaluate(() => window.notesExecuted)).toBeUndefined(); expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await expect(page.getByRole('button', { name: 'Link to a resident', exact: true })).toHaveCount(0);
  });
}

for (const width of [390, 320]) {
test(`unavailable-history recovery keeps the draft and keyboard Reload focus inside the day log at ${width}`, async () => {
  await page.setViewportSize({ width, height: width === 320 ? 760 : 844 }); await page.emulateMedia({ reducedMotion: 'reduce' });
  const notesUrl = `/api/resident-notes?terrarium=${terrarium}&resident_id=fern`;
  const created = await context.request.post(notesUrl, { data: { operation_id: randomUUID(), context_epoch: contextEpoch, date, note: 'Original keeper text.' } });
  expect(created.status()).toBe(201); const original = await created.json();
  await page.goto(`/?tab=tab-timeline&terrarium=${terrarium}&date=${date}`); await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('#btn-caretaker-toggle').click(); await expect(page.locator('#caretaker-note-target')).toBeEnabled(); await page.locator('#caretaker-note-target').selectOption('fern');
  await expect(page.locator('#txt-caretaker-note')).toHaveValue('Original keeper text.'); await page.locator('#txt-caretaker-note').fill('My kept draft.\nThe text remains copyable.');
  let failedReads = 0;
  await page.route('**/api/resident-notes**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() === 'POST' && failedReads < 3) return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'NOTE_REVISION_CONFLICT', error: 'History unavailable' }) });
    if (request.method() === 'GET' && url.searchParams.has('date')) {
      failedReads++;
      if (failedReads === 1) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'NOTE_HISTORY_UNAVAILABLE', error: 'Notes are still unavailable.' }) });
      if (failedReads >= 3) return route.continue();
      return route.fulfill({ json: { terrarium_id: terrarium, date, context_epoch: contextEpoch, installation_timezone: 'UTC', items: [], unavailable: [{ resident_id: 'fern', note_id: original.note_id, date }], skipped_lines: 0 } });
    }
    return route.continue();
  });
  let writes = 0; page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/resident-notes') && request.method() === 'POST') writes++; });
  const unavailable = page.waitForResponse(response => response.url().includes('/revisions?') && response.request().method() === 'POST');
  await page.locator('#btn-save-note').click(); await page.getByRole('button', { name: 'Update note', exact: true }).click(); expect((await unavailable).status()).toBe(409);
  await expect(page.locator('#caretaker-resident-status')).toContainText("This note's history can't be read right now, so it can't be updated. Your text is kept."); expect(failedReads).toBe(0);
  const retry = page.locator('[data-caretaker-resident-action="reload"]'); await expect(retry).toBeVisible(); await retry.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#caretaker-resident-status')).toContainText('Notes are still unavailable.'); await expect(retry).toBeFocused();
  await page.keyboard.press('Enter'); await expect(page.locator('#caretaker-resident-status')).toContainText("This note's history can't be read right now"); await expect(retry).toBeFocused();
  await expect(page.locator('#caretaker-current-note, [data-caretaker-resident-action="review"]')).toHaveCount(0);
  await expect(page.locator('#txt-caretaker-note')).toHaveValue('My kept draft.\nThe text remains copyable.'); await expect(page.locator('#txt-caretaker-note')).toHaveAttribute('readonly', '');
  expect((await page.locator('#txt-caretaker-note').boundingBox()).height).toBeGreaterThanOrEqual(44);
  await expect(page.locator('#btn-save-note')).toBeDisabled(); expect(writes).toBe(1);
  await expect(page.getByRole('button', { name: 'Review draft', exact: true })).toHaveCount(0); expect(failedReads).toBe(2);
  await page.keyboard.press('Enter'); await expect(page.locator('#btn-save-note')).toBeEnabled(); await expect(page.locator('#txt-caretaker-note')).toBeFocused();
  await expect(page.locator('#txt-caretaker-note')).not.toHaveAttribute('readonly', ''); await expect(page.locator('#txt-caretaker-note')).toHaveValue('My kept draft.\nThe text remains copyable.');
  expect(writes).toBe(1); expect(failedReads).toBe(3);
  const payload = await saveResident(true); expect(payload).toEqual({ operation_id: expect.any(String), context_epoch: contextEpoch, note: 'My kept draft.\nThe text remains copyable.' }); expect(writes).toBe(2);
});
}

test('MS-63, TB-08, TB-09: overlapping saves, View-all-notes Timeline refresh with filters, null-resident quarantine, and obscured-header unnamed resident', async () => {
  // Add a second named resident and a third resident via the real lifecycle API so authority stays valid.
  const addedMoss = await context.request.post(`/api/residents?terrarium=${terrarium}`, { data: {
    operation_id: randomUUID(), expected_context_epoch: contextEpoch,
    resident: { id: 'moss', name: 'Moss', species: 'Hyla versicolor' }, arrival_date: '2025-12-01'
  } });
  expect(addedMoss.status(), await addedMoss.text()).toBe(200);
  const afterMossEpoch = (await addedMoss.json()).context_epoch;
  const addedAbronia = await context.request.post(`/api/residents?terrarium=${terrarium}`, { data: {
    operation_id: randomUUID(), expected_context_epoch: afterMossEpoch,
    resident: { id: 'abronia-1', name: 'Legacy Unnamed', species: 'Abronia graminea' }, arrival_date: '2025-12-01'
  } });
  expect(addedAbronia.status(), await addedAbronia.text()).toBe(200);
  const freshEpoch = (await addedAbronia.json()).context_epoch;

  // Seed a quarantined resident_note row with resident_id: null on 2026-01-03 (while 2026-01-02 stays empty for TB-09).
  const obsDir = path.join(fixture.fixtureRoot, 'notes', terrarium, 'observations');
  fs.mkdirSync(obsDir, { recursive: true });
  fs.appendFileSync(path.join(obsDir, `${date}-observations.jsonl`), `${JSON.stringify({
    type: 'resident_note', version: 99, note_id: '44444444-4444-4444-8444-444444444444',
    revision_id: '44444444-4444-4444-8444-444444444444', revises: null,
    terrarium_id: terrarium, resident_id: null, date, note: 'Quarantined row without resident ID'
  })}\n`);

  // TB-08 & TB-09: empty filtered day omits repeated source list and shows terse empty copy.
  await page.goto(`/?tab=tab-timeline&terrarium=${terrarium}&date=2026-01-02`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#tab-timeline .evidence-view-heading')).not.toContainText('Camera frames, keeper photos and caretaker notes.');
  await page.locator('[data-timeline-type="camera"]').click();
  await page.locator('[data-timeline-type="upload"]').click();
  await expect(page.locator('[data-timeline-type="camera"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-timeline-type="upload"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-timeline-type="note"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#timeline-list')).toContainText('Try another date or source.');

  // Navigate to 2026-01-03 (retaining Notes-only filter) where the quarantined null-resident row exists.
  await page.locator('#date-select').fill(date);
  await page.locator('#date-select').dispatchEvent('change');
  await expect(page.locator('#timeline-context')).toContainText(date);
  await expect(page.locator('#timeline-list')).toContainText("This note's history could not be read.");

  // Simulate an unnamed legacy resident in /api/baseline (blank name, species present) while keeping real writes.
  await page.route('**/api/baseline?**', async route => {
    const resp = await route.fetch();
    const json = await resp.json();
    const target = json.data?.residents?.find(r => r.id === 'abronia-1');
    if (target) target.name = '';
    return route.fulfill({ response: resp, json });
  });

  // Gate the first refreshTimeline GET and the second resident POST to exercise overlapping saves.
  let releaseRefresh1, releasePost2, refreshIntercepted = false, postCount = 0;
  const holdRefresh1 = new Promise(resolve => { releaseRefresh1 = resolve; });
  const holdPost2 = new Promise(resolve => { releasePost2 = resolve; });
  const refresh1Done = page.waitForResponse(res => {
    const url = new URL(res.url());
    return url.pathname === '/api/timeline' && url.searchParams.get('refresh') === 'true';
  });
  await page.route('**/api/timeline?**', async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('refresh') === 'true' && !refreshIntercepted) {
      refreshIntercepted = true;
      await holdRefresh1;
    }
    return route.continue();
  });
  await page.route('**/api/resident-notes?**', async route => {
    if (route.request().method() === 'POST') {
      postCount++;
      if (postCount === 2) await holdPost2;
    }
    return route.continue();
  });

  // Quarantined row with resident_id: null must NOT block Caretaker Log!
  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('#caretaker-note-target')).toBeEnabled();
  await expect(page.locator('#caretaker-modal-context')).toBeVisible();
  await expect(page.locator('#caretaker-modal-context')).toContainText(date);
  await expect(page.locator('#caretaker-note-target option[value="abronia-1"]')).toHaveText('Abronia graminea');

  // Save 1 for Fern closes modal and starts the gated Timeline refresh.
  await page.locator('#caretaker-note-target').selectOption('fern');
  await page.locator('#txt-caretaker-note').fill('Fern overlapping save 1');
  await page.locator('#btn-save-note').click();
  await expect(page.locator('#caretaker-modal')).toBeHidden();
  await expect(page.locator('#toast-container')).toContainText('Note saved for Fern.');

  // Reopen log for Moss while Save 1's Timeline refresh is still pending, and start Save 2.
  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('#caretaker-note-target')).toBeEnabled();
  await page.locator('#caretaker-note-target').selectOption('moss');
  await page.locator('#txt-caretaker-note').fill('Moss overlapping save 2');
  await page.locator('#btn-save-note').click();
  await expect(page.locator('#btn-save-note')).toBeDisabled();
  await expect(page.locator('#btn-save-note')).toHaveText('Saving…');

  // Complete Save 1's Timeline refresh now: Moss's save must stay locked and open!
  releaseRefresh1();
  expect([200, 202]).toContain((await refresh1Done).status());
  await expect(page.locator('#caretaker-modal')).toBeVisible();
  await expect(page.locator('#btn-save-note')).toBeDisabled();
  await expect(page.locator('#btn-save-note')).toHaveText('Saving…');
  await expect(page.locator('#caretaker-note-target')).toHaveValue('moss');

  // Now finish Moss's save.
  releasePost2();
  await expect(page.locator('#caretaker-modal')).toBeHidden();
  await expect(page.locator('#toast-container')).toContainText('Note saved for Moss.');

  // Filters must still be preserved after both refreshes, and both cards visible.
  await expect(page.locator('[data-timeline-type="camera"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-timeline-type="upload"]')).toHaveAttribute('aria-pressed', 'false');
  const fernCard = page.locator('.timeline-entry').filter({ has: page.getByRole('heading', { name: 'Resident note · Fern', exact: true }) });
  await expect(fernCard).toContainText('Fern overlapping save 1');

  // Edit via View all notes from Timeline: originating Timeline card refreshes with filters preserved!
  await fernCard.getByRole('button', { name: 'View all notes for Fern', exact: true }).click();
  await expect(page.locator('#notes-title')).toHaveText('Notes: Fern');
  await page.locator('[data-notes-edit]').click();
  await page.locator('#notes-text').fill('Revised via View all notes');
  await page.locator('#notes-save').click();
  await expect(page.locator('#notes-save-status')).toHaveText('Note saved.');
  // Follow-up edit in the same still-open Notes dialog succeeds without false roster conflict.
  await page.locator('[data-notes-edit]').click();
  await page.locator('#notes-text').fill('Second edit via View all notes');
  await page.locator('#notes-save').click();
  await expect(page.locator('#notes-save-status')).toHaveText('Note saved.');
  await page.locator('.weight-dialog-footer [data-notes-close]').click();

  const editedFernCard = page.locator('.timeline-entry').filter({ has: page.getByRole('heading', { name: 'Resident note · Fern Edited', exact: true }) });
  await expect(editedFernCard).toContainText('Second edit via View all notes');
  await expect(page.locator('[data-timeline-type="camera"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-timeline-type="upload"]')).toHaveAttribute('aria-pressed', 'false');

  // Obscure page header and save a note for the unnamed resident: context inside log + species toast stay unambiguous.
  await page.evaluate(() => { document.querySelector('.app-header')?.style.setProperty('visibility', 'hidden'); });
  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('#caretaker-modal-context')).toBeVisible();
  await expect(page.locator('#caretaker-modal-context')).toContainText(date);
  await page.locator('#caretaker-note-target').selectOption('abronia-1');
  await page.locator('#txt-caretaker-note').fill('Unnamed species observation');
  const abroniaSaved = page.waitForResponse(r => r.url().includes('resident_id=abronia-1') && r.request().method() === 'POST');
  await page.locator('#btn-save-note').click();
  const abroniaRes = await abroniaSaved;
  expect(abroniaRes.status()).toBe(201);
  expect(abroniaRes.request().postDataJSON().context_epoch).toBe(freshEpoch);
  await expect(page.locator('#toast-container')).toContainText('Note saved for Abronia graminea.');
  const abroniaHistory = await (await context.request.get(`/api/resident-notes?terrarium=${terrarium}&resident_id=abronia-1`)).json();
  expect(abroniaHistory.items.map(item => item.note)).toEqual(['Unnamed species observation']);
});

test('the acknowledged enclosure note refreshes behind a newer draft, which still needs overwrite confirmation', async () => {
  await page.goto(`/?tab=tab-timeline&terrarium=${terrarium}&date=${date}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('#btn-caretaker-toggle').click();
  const input = page.locator('#txt-caretaker-note');
  const save = page.locator('#btn-save-note');
  await input.fill('First enclosure note');
  const committed = Promise.withResolvers();
  const release = Promise.withResolvers();
  let requests = 0;
  await page.route(url => url.pathname === '/api/caretaker-note', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    requests++;
    const response = await route.fetch();
    committed.resolve(response.status());
    await release.promise;
    return route.fulfill({ response });
  });
  try {
    await save.click();
    expect(await committed.promise).toBe(200);
    await input.fill('Later enclosure draft');
  } finally { release.resolve(); }
  await expect(save).toBeEnabled();
  await expect(page.locator('#timeline-list')).toContainText('First enclosure note');
  await expect(input).toHaveValue('Later enclosure draft');
  await save.click();
  await expect(page.locator('#system-dialog-modal')).toContainText('Overwrite caretaker note?');
  await page.locator('#system-dialog-cancel').click();
  await expect(input).toHaveValue('Later enclosure draft');
  expect(requests).toBe(1);
});

test('a verified account switch scrubs the held day note and blocks an old recipient retry', async () => {
  await page.goto(`/?tab=tab-timeline&terrarium=${terrarium}&date=${date}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('#btn-caretaker-toggle').click();
  const target = page.locator('#caretaker-note-target');
  const input = page.locator('#txt-caretaker-note');
  const save = page.locator('#btn-save-note');
  await target.selectOption('fern');
  let writes = 0;
  await page.route('**/api/resident-notes?**', route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes++;
    return route.abort('failed');
  });
  await input.fill('Private synthetic draft');
  await save.click();
  await expect(save).toHaveText('Retry same note');
  await page.route(url => url.pathname === '/api/auth/status', route => route.fulfill({ json: {
    enabled: true, authenticated: true, user: { id: 'second-owner', role: 'owner' }
  } }));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(input).toHaveValue('');
  await expect(target).not.toContainText('Fern');
  await expect(save).toBeDisabled();
  await expect(page.locator('#caretaker-resident-status')).toBeHidden();
  await page.locator('#btn-caretaker-cancel-secondary').click();
  await page.locator('#btn-caretaker-toggle').click();
  await expect(input).toHaveValue('');
  await expect(target).not.toContainText('Fern');
  await expect(save).toBeDisabled();
  expect(writes).toBe(1);
});

test('MS-88: reopened day log preserves pending retry instructions, exact operation ID and confirmed discard', async () => {
  await page.goto(`/?tab=tab-timeline&terrarium=${terrarium}&date=${date}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  const writes = [];
  let firstCommittedStatus = null;
  await page.route('**/api/resident-notes?**', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes.push(route.request().postData());
    if (writes.length === 1) {
      const committed = await route.fetch();
      firstCommittedStatus = committed.status();
      return route.abort('failed');
    }
    return route.continue();
  });

  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('#caretaker-note-target')).toBeEnabled();
  await page.locator('#caretaker-note-target').selectOption('fern');
  await page.locator('#txt-caretaker-note').fill('Lost reply day note');
  await page.locator('#btn-save-note').click();
  await expect(page.locator('#btn-save-note')).toHaveText('Retry same note');
  expect(firstCommittedStatus).toBe(201);
  await expect(page.locator('#txt-caretaker-note')).toHaveAttribute('readonly', '');

  // Close and reopen Caretaker Log: load() must keep retry instructions and Discard draft visible.
  await page.locator('#btn-caretaker-cancel-secondary').click();
  await expect(page.locator('#caretaker-modal')).toBeHidden();
  await page.route(url => url.pathname === '/api/resident-notes' && url.searchParams.has('date'),
    route => route.fulfill({ status: 503, json: { error: 'History unavailable' } }), { times: 1 });
  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('[data-caretaker-resident-action="reload"]')).toBeVisible();
  await expect(page.locator('[data-caretaker-resident-action="discard"]')).toBeVisible();
  await expect(page.locator('#txt-caretaker-note')).toHaveValue('Lost reply day note');
  await expect(page.locator('#btn-save-note')).toBeDisabled();
  await page.locator('[data-caretaker-resident-action="reload"]').click();
  await expect(page.locator('#btn-save-note')).toBeEnabled();
  expect(writes).toHaveLength(1);
  await expect(page.locator('#caretaker-resident-status')).toContainText('Gaia didn’t confirm this save. Retry sends the same note.');
  await expect(page.locator('[data-caretaker-resident-action="discard"]')).toBeVisible();
  await expect(page.locator('#btn-save-note')).toHaveText('Retry same note');

  // Cancel Discard draft -> preserves draft and exact operation_id.
  await page.locator('[data-caretaker-resident-action="discard"]').click();
  await expect(page.locator('#system-dialog-modal')).toContainText('may already be saved');
  await page.locator('#system-dialog-cancel').click();
  await expect(page.locator('#caretaker-resident-status')).toContainText('Gaia didn’t confirm this save. Retry sends the same note.');
  await expect(page.locator('#txt-caretaker-note')).toHaveValue('Lost reply day note');

  // Retry sends exact same operation_id and gets 200 replay with no duplicate.
  const replay = page.waitForResponse(r => r.url().includes('/api/resident-notes') && r.request().method() === 'POST');
  await page.locator('#btn-save-note').click();
  expect((await replay).status()).toBe(200);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toBe(writes[0]);
  const fernHistory = await (await context.request.get(`/api/resident-notes?terrarium=${terrarium}&resident_id=fern`)).json();
  expect(fernHistory.items).toHaveLength(1);

  // Second lost reply on previous day -> confirmed Discard draft releases the lock for editing again.
  await page.unroute('**/api/resident-notes?**');
  await page.goto(`/?tab=tab-timeline&terrarium=${terrarium}&date=2026-01-02`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.route('**/api/resident-notes?**', route => route.request().method() === 'POST' ? route.abort('failed') : route.continue());
  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('#caretaker-note-target')).toBeEnabled();
  await page.locator('#caretaker-note-target').selectOption('fern');
  await page.locator('#txt-caretaker-note').fill('Abandon this retry');
  await page.locator('#btn-save-note').click();
  await expect(page.locator('#btn-save-note')).toHaveText('Retry same note');
  await page.locator('#btn-caretaker-cancel-secondary').click();
  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('#caretaker-resident-status')).toContainText('Gaia didn’t confirm this save. Retry sends the same note.');
  await page.locator('[data-caretaker-resident-action="discard"]').click();
  await page.locator('#system-dialog-modal').getByRole('button', { name: 'Discard draft' }).click();
  await expect(page.locator('#caretaker-note-target')).toHaveValue('fern');
  await expect(page.locator('#txt-caretaker-note')).not.toHaveAttribute('readonly', '');
  await expect(page.locator('#btn-save-note')).toHaveText('Save Note');
});

test('MS-64: impossible civil dates are refused without writing while leap day 2024-02-29 works and fits 320px/200% text', async () => {
  const obsDir = path.join(fixture.fixtureRoot, 'notes', terrarium, 'observations');
  for (const badDate of ['2026-02-30', '2025-02-29', '2100-02-29', '2026-04-31', '0000-01-01']) {
    expect((await context.request.post(`/api/caretaker-note?terrarium=${terrarium}`, { data: { date: badDate, note: 'Impossible' } })).status()).toBe(400);
    expect((await context.request.get(`/api/caretaker-note?terrarium=${terrarium}&date=${badDate}`)).status()).toBe(400);
    expect(fs.existsSync(path.join(obsDir, `${badDate}-observations.jsonl`))).toBe(false);
  }
  expect((await context.request.post(`/api/caretaker-note?terrarium=${terrarium}`, { data: { date: '2024-02-29', note: 'Leap day observation' } })).status()).toBe(200);

  // Impossible deep link never requests /api/timeline or /api/caretaker-note for 2026-02-30.
  const impossibleCalls = [];
  page.on('request', req => {
    const parsed = new URL(req.url());
    if (parsed.pathname.startsWith('/api/') && req.url().includes('2026-02-30')) impossibleCalls.push(req.url());
  });
  await page.goto(`/?tab=tab-timeline&terrarium=${terrarium}&date=2026-02-30`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#date-select')).not.toHaveValue('2026-02-30');
  expect(impossibleCalls).toEqual([]);

  // Real leap day renders on Timeline and survives Back navigation.
  await page.goto(`/?tab=tab-timeline&terrarium=${terrarium}&date=2024-02-29`);
  await expect(page.locator('#timeline-list')).toContainText('Leap day observation');
  await page.locator('#date-select').fill('2026-01-03');
  await page.locator('#date-select').dispatchEvent('change');
  await expect(page.locator('#timeline-context')).toContainText('2026-01-03');
  await page.goBack();
  await expect(page.locator('#timeline-context')).toContainText('2024-02-29');
  await expect(page.locator('#timeline-list')).toContainText('Leap day observation');

  // Verify 320px at 200% text has no horizontal overflow on Timeline + Caretaker Log context.
  await page.setViewportSize({ width: 320, height: 760 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await expect(page.locator('#timeline-list')).toContainText('Leap day observation');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('#caretaker-modal-context')).toContainText('2024-02-29');
  expect(await page.locator('#caretaker-modal').evaluate(node => [node, node.querySelector('.caretaker-modal-card')].every(el => el.scrollWidth <= el.clientWidth))).toBe(true);
});
