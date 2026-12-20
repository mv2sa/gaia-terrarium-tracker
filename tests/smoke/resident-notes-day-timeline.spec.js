const { test, expect } = require('@playwright/test');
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
