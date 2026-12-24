const { test, expect } = require('@playwright/test');
const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');
const { startWeightFixture } = require('./ex04-fixture');
const { expectResidentClose, historyFocus } = require('../helpers/resident-dialog-close');
const { checkNotesScope } = require('../helpers/resident-scope-focus');
const { warningLayouts, checkDiscardWarning } = require('../helpers/resident-discard-warning');
const { travelWidths, discardFlows, checkTabOrder, checkInterruptedDiscard } = require('../helpers/resident-invalidation');

let fixture, context, page, contextEpoch;
const terrarium = 'weight-habitat', resident = 'fern', date = '2026-01-03';
const noteUrl = `/api/resident-notes?terrarium=${terrarium}&resident_id=${resident}`;
test.beforeEach(async ({ browser }) => {
  fixture = await startWeightFixture({ sensorMap: true });
  context = await browser.newContext({ baseURL: fixture.baseURL });
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await context.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
  await context.request.get('/api/auth/status');
  const password = 'synthetic-composed-password';
  expect((await context.request.post('/api/auth/setup', { data: { setupToken: await fixture.command('token'), username: 'NotesOwner', email: 'notes-owner@example.test', password, confirmPassword: password } })).status()).toBe(200);
  contextEpoch = (await (await context.request.get(noteUrl)).json()).context_epoch;
  expect(contextEpoch).toMatch(/^[a-f0-9]{64}$/);
  page = await context.newPage();
});
test.afterEach(async () => { try { await context?.close(); } finally { await fixture?.stop(); } });

for (const [width, height, scale] of warningLayouts) {
  test(`notes keyboard discard warning ${width}x${height} ${scale}%`, async ({}, info) => {
    await checkDiscardWarning(page, info, { kind: 'notes', terrarium, width, height, scale });
  });
}

for (const width of travelWidths) {
  test(`Notes redacted notice at ${width}px`, async ({}, info) => {
    await checkTabOrder(page, info, { kind: 'notes', terrarium, width });
  });
}
for (const flow of discardFlows.notes) for (const accept of [true, false]) {
  test(`Notes ${flow} discard during account change: ${accept ? 'accept' : 'keep'}`, async ({}, info) => {
    await checkInterruptedDiscard(page, info, { kind: 'notes', url: noteUrl, terrarium, flow, accept });
  });
}

async function openNotes() {
  const trigger = page.getByRole('button', { name: 'Notes for Fern', exact: true });
  await trigger.click(); await expect(page.locator('#notes-add')).toBeEnabled();
  await expect(page.locator('#notes-title')).toHaveText('Notes: Fern');
  await expect(page.locator('#notes-editor')).toBeHidden(); await expect(page.locator('#notes-add')).toBeVisible();
}
async function saved() {
  const result = page.waitForResponse(response => new URL(response.url()).pathname.startsWith('/api/resident-notes') && response.request().method() === 'POST');
  await page.locator('#notes-save').click(); const response = await result;
  expect(response.status(), await response.text()).toBe(201); await expect(page.locator('#notes-save-status')).toHaveText('Note saved.');
  await expect(page.locator('#notes-editor')).toBeHidden(); await expect(page.locator('#notes-add')).toBeVisible();
  expect(await page.locator('#resident-notes-modal').evaluate(node => node.contains(document.activeElement))).toBe(true);
  return response.request().postDataJSON();
}

test('submission focus survives unchanged, unavailable-history and uncertain responses without overriding a deliberate focus move', async () => {
  expect((await context.request.post(noteUrl, { data: { operation_id: randomUUID(), context_epoch: contextEpoch, date, note: 'Synthetic saved focus note' } })).status()).toBe(201);
  await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  for (const [status, code] of [[400, 'NOTE_UNCHANGED'], [409, 'NOTE_REVISION_CONFLICT'], [503, 'NOTE_HISTORY_UNAVAILABLE']]) {
    await openNotes(); await page.locator('[data-notes-edit]').click(); await page.locator('#notes-text').fill('Synthetic focus draft');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    await page.route('**/api/resident-notes**', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      await pending; await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ code, error: 'Synthetic request failure' }) });
    });
    await page.locator('#notes-save').click();
    const close = await expectResidentClose(page.locator('#resident-notes-modal'));
    await expect(close).toBeFocused();
    await page.keyboard.press('Tab'); await expect(page.locator('#notes-search')).toBeFocused();
    await page.keyboard.press('Shift+Tab'); await expect(close).toBeFocused(); release();
    await expect(page.locator('#notes-save-status')).toContainText(status === 400 ? 'No changes to save.' : status === 409 ? "This note's history can't be read right now, so it can't be updated. Your text is kept." : 'Retry sends the exact same note');
    await expect(page.locator('[data-notes-review]')).toHaveCount(0);
    await expect(page.locator('.weight-dialog-header [data-notes-close]')).toBeFocused();
    await close.click();
    if (status !== 400) await page.locator('#system-dialog-modal').getByRole('button', { name: 'Discard draft', exact: true }).click();
    await expect(page.locator('#resident-notes-modal')).toHaveCount(0);
    await page.unroute('**/api/resident-notes**');
  }
});

for (const width of [390, 320]) {
  test(`unavailable-history Reload preserves the draft, remains blocked until readable, then waits for Save at ${width}`, async () => {
    await page.setViewportSize({ width, height: width === 320 ? 760 : 844 }); await page.emulateMedia({ reducedMotion: 'reduce' });
    const created = await context.request.post(noteUrl, { data: { operation_id: randomUUID(), context_epoch: contextEpoch, date, note: 'Original keeper note.' } });
    expect(created.status()).toBe(201); const original = await created.json();
    await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`); await expect(page.locator('#app-loading-splash')).toBeHidden(); await openNotes();
    await page.locator('[data-notes-edit]').click(); const draft = 'Kept keeper draft.\nThe text remains copyable.'; await page.locator('#notes-text').fill(draft);
    let writes = 0, reads = 0;
    await page.route('**/api/resident-notes**', async route => {
      if (route.request().method() === 'POST') {
        writes++;
        if (writes === 1) return route.fulfill({ status: 409, json: { code: 'NOTE_REVISION_CONFLICT', error: 'History unavailable' } });
      } else if (route.request().method() === 'GET') {
        reads++;
        if (reads === 1) return route.fulfill({ json: { terrarium_id: terrarium, resident_id: resident, context_epoch: contextEpoch, installation_timezone: 'UTC', items: [], unavailable: [{ note_id: original.note_id, date }], skipped_lines: 0 } });
      }
      return route.continue();
    });
    await page.locator('#notes-save').click();
    const reload = page.locator('#notes-save-status [data-notes-reload-draft]');
    await expect(reload).toBeVisible(); await expect(reload).toHaveText('Reload');
    const message = "This note's history can't be read right now, so it can't be updated. Your text is kept.";
    await expect(page.locator('#notes-save-status')).toContainText(message); await expect(page.locator('#notes-text')).toHaveAttribute('readonly', ''); await expect(page.locator('#notes-save')).toBeDisabled();
    expect(reads).toBe(0); expect(writes).toBe(1);
    expect(await page.locator('#notes-text').evaluate(node => { node.select(); return node.selectionEnd - node.selectionStart; })).toBe(draft.length);
    await layout(); await reload.focus(); await page.keyboard.press('Enter');
    await expect(reload).toBeFocused(); await expect(page.locator('#notes-save-status')).toContainText(message);
    await expect(page.locator('#notes-text')).toHaveValue(draft); await expect(page.locator('#notes-save')).toBeDisabled(); expect(writes).toBe(1);
    await page.keyboard.press('Enter'); await expect(page.locator('#notes-save')).toBeEnabled(); await expect(page.locator('#notes-text')).toBeFocused();
    await expect(page.locator('#notes-text')).toHaveValue(draft); await expect(page.locator('#notes-text')).not.toHaveAttribute('readonly', '');
    await expect(reload).toHaveCount(0); await expect(page.locator('#notes-editor-title')).toHaveText('Edit note'); expect(reads).toBe(2); expect(writes).toBe(1);
    const payload = await saved(); expect(payload).toEqual({ operation_id: expect.any(String), context_epoch: contextEpoch, note: draft }); expect(writes).toBe(2);
    const history = await (await context.request.get(noteUrl)).json(); expect(history.items[0].note_id).toBe(original.note_id); expect(history.items[0].note).toBe(draft); expect(history.items[0].revisions).toHaveLength(2);
  });
}

for (const mode of ['create', 'revise']) {
  test(`another client changing the roster blocks a ${mode} from ${mode === 'create' ? 'Settings' : 'Timeline'} without losing its draft`, async ({ browser }) => {
    const original = await context.request.post(noteUrl, { data: { operation_id: randomUUID(), context_epoch: contextEpoch, date, note: 'Earlier note' } });
    expect(original.status()).toBe(201);
    if (mode === 'create') {
      await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`);
      await openNotes();
      await page.locator('#notes-add').click();
      await page.locator('#notes-date').fill(date);
    } else {
      await page.goto(`/?tab=tab-timeline&terrarium=${terrarium}&date=${date}`);
      await page.getByRole('button', { name: 'View all notes for Fern', exact: true }).click();
      await page.locator('[data-notes-edit]').click();
    }
    await page.locator('#notes-text').fill('Private unsaved draft');
    const second = await browser.newContext({ baseURL: fixture.baseURL });
    try {
      await second.request.get('/api/auth/status');
      const login = await second.request.post('/api/auth/login', { data: { email: 'notes-owner@example.test', password: 'synthetic-composed-password' } });
      expect(login.status()).toBe(200);
      // The same IDs and date remain eligible after this change.
      const archive = await second.request.post(`/api/residents/${resident}/archive?terrarium=${terrarium}`, { data: {
        operation_id: randomUUID(), expected_context_epoch: contextEpoch, reason: 'rehomed', departure_date: '2026-01-04'
      } });
      expect(archive.status()).toBe(200);
      const pending = page.waitForResponse(res => res.url().includes('/api/resident-notes') && res.request().method() === 'POST');
      await page.locator('#notes-save').click();
      const rejected = await pending;
      expect(rejected.request().postDataJSON().context_epoch).toBe(contextEpoch);
      expect(rejected.status()).toBe(409);
      expect((await rejected.json()).code).toBe('NOTE_EPOCH_CONFLICT');
      await expect(page.locator('#notes-save')).toBeDisabled();
      await expect(page.locator('#notes-save-status')).toContainText('Copy');
      await expect(page.locator('#notes-text')).toHaveValue('Private unsaved draft');
      await expect(page.locator('#notes-text')).toBeEnabled();
      const history = await (await second.request.get(noteUrl)).json();
      expect(history.context_epoch).not.toBe(contextEpoch);
      expect(history.items).toHaveLength(1);
      expect(history.items[0].note).toBe('Earlier note');
      expect(history.items[0].revisions).toHaveLength(1);
    } finally { await second.close(); }
  });

  test(`an uncertain ${mode} retries the identical persisted request and returns 200 without a duplicate version`, async () => {
    if (mode === 'revise') {
      const created = await context.request.post(noteUrl, { data: { operation_id: randomUUID(), context_epoch: contextEpoch, date, note: 'Original note' } });
      expect(created.status()).toBe(201);
    } else {
      expect((await (await context.request.get(noteUrl)).json()).items).toHaveLength(0);
    }
    await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`); await expect(page.locator('#app-loading-splash')).toBeHidden();
    await openNotes();
    if (mode === 'revise') await page.locator('[data-notes-edit]').click();
    else { await page.locator('#notes-add').click(); await page.locator('#notes-date').fill(date); }
    await page.locator('#notes-text').fill('An exact synthetic retry note.');
    const writes = [];
    await page.route('**/api/resident-notes**', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      writes.push({ url: route.request().url(), body: route.request().postData() });
      if (writes.length > 1) return route.continue();
      const committed = await route.fetch(); expect(committed.status(), await committed.text()).toBe(201);
      await route.abort('failed');
    });
    await page.locator('#notes-save').click(); await expect(page.locator('#notes-save')).toHaveText('Retry same note');
    await expect(page.locator('#notes-text')).toHaveAttribute('readonly', '');
    const replay = page.waitForResponse(response => response.url().includes('/api/resident-notes') && response.request().method() === 'POST');
    await page.locator('#notes-save').click(); const response = await replay; expect(response.status(), await response.text()).toBe(200);
    await expect(page.locator('#notes-save-status')).toHaveText('Note saved.'); expect(writes).toHaveLength(2); expect(writes[1]).toEqual(writes[0]);
    await expect(page.locator('[data-notes-review]')).toHaveCount(0); await expect(page.locator('#notes-editor-title')).toHaveText('Add note');
    const history = await (await context.request.get(noteUrl)).json(); expect(history.items).toHaveLength(1);
    expect(history.items[0].revisions).toHaveLength(mode === 'revise' ? 2 : 1);
  });
}

for (const [width, height] of [[667, 320], [390, 844]]) {
  test(`keyboard recovery in a long Notes history keeps focus visible at ${width}px`, async () => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    for (let i = 0; i < 8; i++) {
      const result = await context.request.post(noteUrl, { data: {
        operation_id: randomUUID(), context_epoch: contextEpoch, date, note: `Earlier synthetic record ${i}`
      } });
      expect(result.status()).toBe(201);
    }
    const prior = (await (await context.request.get(noteUrl)).json()).items;
    expect(prior).toHaveLength(8);
    await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    const trigger = page.getByRole('button', { name: 'Notes for Fern', exact: true });
    await trigger.focus();
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.allSettled(document.getAnimations().filter(a => Number.isFinite(a.effect.getComputedTiming().endTime)).map(a => a.finished));
    });
    await trigger.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
    const origin = await page.evaluate(() => window.scrollY);
    expect(origin).toBeGreaterThan(0);
    await page.keyboard.press('Enter');
    await expect(page.locator('#notes-add')).toBeEnabled();
    await page.locator('#notes-add').press('Enter');
    await page.locator('#notes-date').fill(date);
    const draft = 'Keep this exact synthetic note.';
    await page.locator('#notes-text').fill(draft);
    const save = page.locator('#notes-save');
    const modal = page.locator('#resident-notes-modal');
    const close = await expectResidentClose(modal);
    const writes = [];
    const gates = [Promise.withResolvers(), Promise.withResolvers()];
    await page.route('**/api/resident-notes**', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const attempt = writes.length;
      writes.push({ url: route.request().url(), body: route.request().postData() });
      if (!gates[attempt]) return route.abort();
      await gates[attempt].promise;
      if (attempt === 1) return route.continue();
      const committed = await route.fetch();
      expect(committed.status()).toBe(201);
      await route.abort('failed');
    });
    async function visibleFocus(control) {
      await expect(control).toBeFocused();
      await expect(control).toBeInViewport({ ratio: 0.95 });
      expect(await control.evaluate(node => {
        const r = node.getBoundingClientRect();
        return [node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)), window.scrollY, document.body.style.top];
      })).toEqual([true, 0, `-${origin}px`]);
    }
    try {
      await save.focus();
      await page.keyboard.press('Enter');
      await expect(save).toBeDisabled();
      await visibleFocus(close);
      await expect(page.locator('#notes-draft-status')).toHaveText('Saving…');
      await expectResidentClose(modal);
      await expect.poll(() => writes.length).toBe(1);
      expect(new URL(writes[0].url).pathname + new URL(writes[0].url).search).toBe(noteUrl);
      expect(JSON.parse(writes[0].body)).toMatchObject({ note: draft, date, context_epoch: contextEpoch });
      gates[0].resolve();
      await expect(page.locator('#notes-save-status')).toContainText('Retry sends the exact same note');
      await visibleFocus(save);
      await expect(save).toHaveAccessibleName('Retry same note');
      await expect(page.locator('#notes-save-status')).toBeInViewport();
      await expect(page.locator('#notes-text')).toHaveValue(draft);
      await expect(page.locator('#notes-text')).toHaveAttribute('readonly', '');
      expect(writes).toHaveLength(1);
      const replay = page.waitForResponse(r => r.url() === writes[0].url && r.request().method() === 'POST');
      await page.keyboard.press('Enter');
      await expect(save).toBeDisabled();
      await visibleFocus(close);
      await page.keyboard.press('Tab');
      await visibleFocus(page.locator('#notes-search'));
      if (width === 390) await page.keyboard.press('Shift+Tab');
      const chosen = width === 390 ? close : page.locator('#notes-search');
      await visibleFocus(chosen);
      const top = (await close.boundingBox()).y;
      gates[1].resolve();
      expect((await replay).status()).toBe(200);
      await expect(page.locator('#notes-save-status')).toHaveText('Note saved.');
      await visibleFocus(chosen);
      await expectResidentClose(modal);
      expect(Math.abs((await close.boundingBox()).y - top)).toBeLessThan(3);
      await close.focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#resident-notes-modal')).toHaveCount(0);
      await expect(trigger).toBeFocused();
      expect(await page.evaluate(() => window.scrollY)).toBe(origin);
      expect(writes).toEqual([writes[0], writes[0]]);
      const items = (await (await context.request.get(noteUrl)).json()).items;
      const id = JSON.parse(writes[0].body).operation_id;
      expect(items.filter(item => item.note_id !== id)).toEqual(prior);
      expect(items.filter(item => item.note_id === id)).toEqual([expect.objectContaining({
        note: draft, date, revisions: [expect.objectContaining({ note: draft })]
      })]);
    } finally {
      for (const gate of gates) gate.resolve();
    }
  });
}

for (const stage of ['initial', 'retry', 'draft', 'forward', 'failure', 'closed']) {
  test(`delayed Notes history keeps the chosen Close visible during ${stage} loading`, async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    for (let i = 0; i < 8; i++) {
      const result = await context.request.post(noteUrl, { data: {
        operation_id: randomUUID(), context_epoch: contextEpoch, date, note: `Synthetic history ${i}`
      } });
      expect(result.status()).toBe(201);
    }
    const prior = (await (await context.request.get(noteUrl)).json()).items;
    expect(prior).toHaveLength(8);
    await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    const gate = Promise.withResolvers();
    let reads = 0, writes = 0;
    await page.route('**/api/resident-notes**', async route => {
      if (route.request().method() !== 'GET') {
        writes++;
        return route.fulfill({ status: 409, json: { code: 'NOTE_REVISION_CONFLICT', error: 'History unavailable' } });
      }
      reads++;
      if (stage === 'retry' && reads === 1) return route.fulfill({ status: 503, json: { error: 'Read interrupted' } });
      if (stage === 'draft' && reads === 1) return route.continue();
      await gate.promise;
      if (stage === 'failure') return route.fulfill({ status: 503, json: { error: 'Delayed read failed' } });
      return route.continue();
    });
    const modal = page.locator('#resident-notes-modal');
    const draft = 'Keep while reloading.';
    try {
      const trigger = page.getByRole('button', { name: 'Notes for Fern', exact: true });
      await trigger.click();
      if (stage === 'retry') await page.locator('[data-notes-reload]').press('Enter');
      if (stage === 'draft') {
        await page.locator('[data-notes-edit]').first().press('Enter');
        await page.locator('#notes-text').fill(draft);
        await page.locator('#notes-save').press('Enter');
        await page.locator('[data-notes-reload-draft]').press('Enter');
      }
      await expect(page.locator('#notes-load-status')).toHaveText('Loading notes…');
      await expect.poll(() => reads).toBe(['retry', 'draft'].includes(stage) ? 2 : 1);
      const chosen = await expectResidentClose(modal);
      await chosen.focus();
      await page.keyboard.press(stage === 'forward' ? 'Tab' : 'Shift+Tab');
      if (stage === 'draft') await page.keyboard.press('Tab');
      await expect(chosen).toBeFocused();
      await expect(chosen).toBeInViewport({ ratio: 0.95 });
      const locked = await page.evaluate(() => document.body.style.top);
      if (stage === 'closed') {
        const aborted = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/api/resident-notes');
        await page.keyboard.press('Enter');
        await expect(page.locator('#resident-notes-modal')).toHaveCount(0);
        gate.resolve();
        await aborted;
      } else {
        gate.resolve();
        if (stage === 'failure') await expect(page.locator('#notes-load-status')).toHaveText('Delayed read failed');
        else await expect(page.locator('.notes-record')).toHaveCount(8);
        await expect(chosen).toBeFocused();
        await expect(chosen).toBeInViewport({ ratio: 0.95 });
        await expectResidentClose(modal);
        expect(await page.evaluate(() => [window.scrollY, document.body.style.top])).toEqual([0, locked]);
        if (stage === 'draft') {
          await expect(page.locator('#notes-text')).toHaveValue(draft);
          await expect(page.locator('#notes-save')).toBeEnabled();
        } else {
          await expect(page.locator('#notes-editor')).toBeHidden();
        }
        await page.keyboard.press('Enter');
        if (stage === 'draft') await page.getByRole('button', { name: 'Discard draft', exact: true }).press('Enter');
      }
      await expect(page.locator('#resident-notes-modal')).toHaveCount(0);
      await expect(trigger).toBeFocused();
      expect(await page.evaluate(() => window.scrollY)).toBe(-parseFloat(locked));
      expect(reads).toBe(['retry', 'draft'].includes(stage) ? 2 : 1);
      expect(writes).toBe(stage === 'draft' ? 1 : 0);
      expect((await (await context.request.get(noteUrl)).json()).items).toEqual(prior);
    } finally {
      gate.resolve();
    }
  });
}

async function editDeepHistory(width, height) {
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const id = randomUUID();
  for (let i = 0; i < 10; i++) {
    const created = await context.request.post(noteUrl, { data: {
      operation_id: i ? randomUUID() : id, context_epoch: contextEpoch,
      date: `2026-01-${String(i + 3).padStart(2, '0')}`, note: `Synthetic entry ${i + 1}`
    } });
    expect(created.status()).toBe(201);
  }
  const revision = `/api/resident-notes/${id}/revisions?terrarium=${terrarium}&resident_id=${resident}`;
  const revised = await context.request.post(revision, { data: {
    operation_id: randomUUID(), context_epoch: contextEpoch, note: 'Revised synthetic entry'
  } });
  expect(revised.status()).toBe(201);
  const prior = (await (await context.request.get(noteUrl)).json()).items;
  expect(prior).toHaveLength(10);
  expect(prior.find(note => note.note_id === id)).toMatchObject({ note: 'Revised synthetic entry' });
  await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await openNotes();
  const draft = 'Keep this revision.';
  await page.locator(`[data-notes-edit="${id}"]`).press('Enter');
  await page.locator('#notes-text').fill(draft);
  return { id, revision, prior, draft };
}

const handoffs = ['conflict', 'rebuilt', 'failed', 'close', 'search', 'edit', 'filtered'];
for (const [width, height] of [[390, 844], [667, 320]]) {
  for (const choice of ['epoch', 'missing', 'workspace', 'replay', 'close', 'reload', 'confirm', 'revoke']) {
    test(`Notes scope handoff ${choice} at ${width}px`, async ({}, info) => {
      const { id, prior, draft } = await editDeepHistory(width, height);
      await checkNotesScope(page, info, { choice, id, draft });
      expect((await (await context.request.get(noteUrl)).json()).items).toEqual(prior);
    });
  }
  for (const outcome of handoffs) test(`deep history focus after ${outcome} at ${width}px`, async ({}, info) => {
    const { id, revision, prior, draft } = await editDeepHistory(width, height);
    const gate = Promise.withResolvers();
    const reload = Promise.withResolvers();
    const writes = [];
    await page.route('**/api/resident-notes**', async route => {
      if (route.request().method() === 'GET') {
        await reload.promise;
        if (outcome === 'failed') return route.fulfill({ status: 503, json: { error: 'History offline' } });
        return route.continue();
      }
      writes.push({ url: route.request().url(), payload: route.request().postDataJSON() });
      await gate.promise;
      if (outcome === 'conflict') return route.fulfill({ status: 409, json: { code: 'NOTE_REVISION_CONFLICT', error: 'Unavailable history' } });
      return route.continue();
    });
    try {
      await page.locator('#notes-save').press('Enter');
      await expect.poll(() => writes.length).toBe(1);
      await expect(page.locator('[data-notes-close]')).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      const summary = page.locator(`[data-notes-id="${id}"] summary`);
      await expect(summary).toBeFocused();
      await page.keyboard.press('Enter');
      const before = await historyFocus(page, info, 'pending');
      expect(before).toMatchObject({ focus: 'SUMMARY', visible: true, ring: 'solid', pageY: 0 });
      expect(before.scrollTop).toBeGreaterThan(height);
      if (outcome === 'filtered') {
        // Match the old revision but not its replacement without moving focus off the disclosure.
        await page.locator('#notes-search').evaluate(node => {
          node.value = 'Revised synthetic';
          node.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }
      gate.resolve();
      if (outcome === 'conflict') {
        await expect(page.locator('#notes-editor-title')).toHaveText('Kept draft');
        const after = await historyFocus(page, info, 'conflict');
        expect(after).toMatchObject({ focus: 'notes-title', visible: true, ring: 'solid', pageY: 0, lock: before.lock });
        await expect(summary).toHaveCount(0);
        await expect(page.locator('#notes-text')).toHaveValue(draft);
        await expect(page.locator('#notes-text')).toHaveAttribute('readonly', '');
        await expect(page.locator('#notes-save')).toBeDisabled();
        expect((await (await context.request.get(noteUrl)).json()).items).toEqual(prior);
      } else {
        await expect(page.locator('#notes-load-status')).toHaveText('Loading notes…');
        expect(await historyFocus(page, info, 'loading')).toMatchObject({ focus: 'notes-title', visible: true, pageY: 0, lock: before.lock });
        if (outcome === 'close' || outcome === 'search') await page.keyboard.press('Tab');
        if (outcome === 'search') await page.keyboard.press('Tab');
        reload.resolve();
        await expect(page.locator('#notes-save-status')).toContainText('Note saved');
        const after = await historyFocus(page, info, outcome);
        expect(after).toMatchObject({ visible: true, pageY: 0, lock: before.lock, ring: 'solid' });
        if (outcome === 'close') {
          const close = await expectResidentClose(page.locator('#resident-notes-modal'));
          await expect(close).toBeFocused();
          expect(after.scrollTop).toBe(0);
        } else {
          const focus = { rebuilt: 'SUMMARY', failed: 'notes-title', search: 'notes-search', filtered: 'notes-search', edit: 'SUMMARY' };
          expect(after.focus).toBe(focus[outcome]);
        }
        if (outcome === 'edit') {
          await expect(summary).toBeFocused();
          await page.keyboard.press('Tab');
          await expect(page.locator(`[data-notes-edit="${id}"]`)).toBeFocused();
          await page.keyboard.press('Enter');
          await page.locator('[data-notes-cancel]').press('Enter');
          expect(await historyFocus(page, info, 'edit-return')).toMatchObject({ focus: 'BUTTON', visible: true, pageY: 0 });
          await expect(page.locator(`[data-notes-edit="${id}"]`)).toBeFocused();
        } else if (outcome === 'failed') {
          await expect(page.locator('[data-notes-reload]')).toBeVisible();
        } else {
          await expect(page.locator(`[data-notes-id="${id}"] details`)).toHaveAttribute('open', '');
        }
        const stored = (await (await context.request.get(noteUrl)).json()).items;
        expect(stored.filter(x => x.note_id !== id)).toEqual(prior.filter(x => x.note_id !== id));
        expect(stored.find(x => x.note_id === id)).toMatchObject({ note: draft, revision_id: writes[0].payload.operation_id });
        expect(stored.find(x => x.note_id === id).revisions).toHaveLength(3);
      }
      expect(writes).toEqual([{ url: new URL(revision, fixture.baseURL).href,
        payload: { note: draft, context_epoch: contextEpoch, operation_id: expect.any(String) } }]);
    } finally {
      gate.resolve();
      reload.resolve();
    }
  });
}

async function layout() {
  const modal = page.locator('#resident-notes-modal');
  expect(await modal.evaluate(node => [node, node.querySelector('.weight-dialog-card'), node.querySelector('.weight-dialog-body'), ...node.querySelectorAll('.notes-record, .notes-editor')].every(element => element.scrollWidth <= element.clientWidth))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expectResidentClose(modal);
  const sizes = await modal.locator('button:visible, input:visible, textarea:visible, summary:visible').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
  expect(sizes.every(height => height >= 44)).toBe(true);
}
async function capture(state, width, info) {
  await page.mouse.move(0, 0); await layout();
  const filename = `lb05-real-${state}-${width}.png`;
  await page.screenshot({ path: process.env.LB05_REVIEW_DIR ? path.join(process.env.LB05_REVIEW_DIR, filename) : info.outputPath(filename), animations: 'disabled' });
}

async function insideBody(modal, selectors) {
  await expectResidentClose(page.locator(modal));
  const geometry = await page.locator(modal).evaluate((node, selectors) => {
    const box = element => { const rect = element.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom }; };
    const body = node.querySelector('.weight-dialog-body');
    return { body: box(body), header: box(node.querySelector('.weight-dialog-header')), padding: parseFloat(getComputedStyle(body).paddingBottom),
      controls: selectors.map(selector => ({ selector, ...box(node.querySelector(selector)) })) };
  }, selectors);
  expect(geometry.body.top).toBeGreaterThanOrEqual(geometry.header.bottom - 1);
  expect(geometry.padding).toBeGreaterThanOrEqual(12);
  for (const control of geometry.controls) {
    expect(control.top, `${control.selector} is above the scroll viewport`).toBeGreaterThanOrEqual(geometry.body.top);
    expect(control.bottom, `${control.selector} leaves the viewport`).toBeLessThanOrEqual(geometry.body.bottom);
  }
  return geometry;
}

for (const [width, height] of [[1280, 900], [390, 844], [320, 760]]) {
  test(`notes and weight last controls stay clear of Close after scrolling and keyboard focus at ${width}`, async ({}, info) => {
    await page.setViewportSize({ width, height }); await page.emulateMedia({ reducedMotion: 'reduce' });
    for (let index = 0; index < 3; index++) {
      const created = await context.request.post(noteUrl, { data: { operation_id: randomUUID(), context_epoch: contextEpoch, date: index === 2 ? '2026-01-04' : date,
        note: `Synthetic keeper record ${index + 1}.\nMoved the cork perch.\nRecorded the new position.\nRetained the earlier keeper context.` } });
      expect(created.status(), await created.text()).toBe(201);
    }
    await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`); await expect(page.locator('#app-loading-splash')).toBeHidden();
    await openNotes();
    const observationFiles = ['2026-01-03-observations.jsonl', '2026-01-04-observations.jsonl']
      .map(name => path.join(fixture.fixtureRoot, 'notes', terrarium, 'observations', name));
    const before = observationFiles.map(file => fs.readFileSync(file));
    const noteRequests = [];
    const track = request => { if (new URL(request.url()).pathname.startsWith('/api/resident-notes')) noteRequests.push(request); };
    page.on('request', track);
    const search = page.getByRole('searchbox', { name: 'Find in current notes' });
    const day = page.getByLabel('On date', { exact: true });
    const clear = page.getByRole('button', { name: 'Clear filters', exact: true });
    await search.focus(); await page.keyboard.type('  KEEPER RECORD  '); await expect(page.locator('.notes-record:visible')).toHaveCount(3);
    await day.fill(date); await expect(page.locator('.notes-record:visible')).toHaveCount(2);
    await search.fill('no such synthetic note'); await expect(page.getByText('No matching notes', { exact: true })).toBeVisible();
    await clear.focus(); await page.keyboard.press('Enter'); await expect(search).toHaveValue(''); await expect(day).toHaveValue('');
    await expect(page.locator('.notes-record:visible')).toHaveCount(3); await layout();
    expect(noteRequests).toHaveLength(0); page.off('request', track);
    expect(observationFiles.map(file => fs.readFileSync(file))).toEqual(before);
    await page.locator('#notes-add').click(); await page.locator('#notes-date').fill(date); await page.locator('#notes-text').fill('A synthetic reachability note.'); await saved();
    await expect(page.locator('#notes-add')).toBeFocused();
    const modal = '#resident-notes-modal', body = page.locator(`${modal} .weight-dialog-body`);
    await page.locator('#notes-add').focus(); await page.keyboard.press('Enter');
    await expect(page.locator('#notes-text')).toBeFocused(); await expect(page.locator('#notes-add')).toBeHidden();
    await page.locator('#notes-save').scrollIntoViewIfNeeded();
    const scrolled = await insideBody(modal, ['#notes-characters', '#notes-save', '[data-notes-cancel]']);
    expect(scrolled.body.bottom - scrolled.controls.at(-1).bottom).toBeGreaterThanOrEqual(12);
    await body.evaluate(node => { node.scrollTop = 0; });
    await page.locator('#notes-save').focus();
    await expect(page.locator('#notes-save')).toBeFocused();
    const focused = await insideBody(modal, ['#notes-characters', '#notes-save', '[data-notes-cancel]']);
    expect(focused.body.bottom - focused.controls.at(-1).bottom).toBeGreaterThanOrEqual(12);
    await page.screenshot({ path: process.env.LB05_REVIEW_DIR ? path.join(process.env.LB05_REVIEW_DIR, `polish-notes-dialog-reachable-${width}.png`) : info.outputPath(`polish-notes-dialog-reachable-${width}.png`), animations: 'disabled' });
    await info.attach('notes-scroll-reachability', { body: JSON.stringify({ width, scrolled, focused }), contentType: 'application/json' });
    await page.locator(`${modal} [data-notes-close]`).click();

    const weightsUrl = `/api/resident-weights?terrarium=${terrarium}&resident_id=${resident}`;
    const history = await (await context.request.get(weightsUrl)).json();
    expect((await context.request.post(weightsUrl, { data: { operation_id: randomUUID(), context_epoch: history.context_epoch, source_value: '920.000001', source_unit: 'g', measured_date: date } })).status()).toBe(201);
    await page.getByRole('button', { name: 'Measurements for Fern', exact: true }).click(); await expect(page.locator('#weight-save')).toBeEnabled();
    await page.locator('#weight-display-unit').selectOption('oz'); await expect(page.locator('#weight-preference-status')).toHaveText('Saved.');
    await page.locator('[data-weight-correct]').click(); await page.locator('#weight-recorded-date').selectOption(date); await expect(page.locator('#weight-value')).toHaveValue('920.000001');
    const weightModal = '#resident-weight-modal', weightBody = page.locator(`${weightModal} .weight-dialog-body`);
    await weightBody.evaluate(node => { node.scrollTop = node.scrollHeight; });
    const weightScrolled = await insideBody(weightModal, ['#weight-save', '[data-weight-new]']);
    expect(weightScrolled.body.bottom - weightScrolled.controls.at(-1).bottom).toBeGreaterThanOrEqual(12);
    const weightFocused = [];
    for (const [selector, steps] of [['#weight-save', 2], ['[data-weight-new]', 1]]) {
      await weightBody.evaluate(node => { node.scrollTop = 0; }); await page.locator(`${weightModal} [data-weight-close]`).focus();
      for (let step = 0; step < steps; step++) await page.keyboard.press('Shift+Tab');
      await expect(page.locator(selector)).toBeFocused();
      const geometry = await insideBody(weightModal, [selector]);
      expect(geometry.body.bottom - geometry.controls[0].bottom).toBeGreaterThanOrEqual(12);
      weightFocused.push(geometry);
    }
    await page.screenshot({ path: process.env.LB05_REVIEW_DIR ? path.join(process.env.LB05_REVIEW_DIR, `polish-weights-dialog-reachable-${width}.png`) : info.outputPath(`polish-weights-dialog-reachable-${width}.png`), animations: 'disabled' });
    await info.attach('weight-scroll-reachability', { body: JSON.stringify({ width, scrolled: weightScrolled, focused: weightFocused }), contentType: 'application/json' });
  });
}

for (const [width, height] of [[1280, 900], [390, 844], [320, 760]]) {
  test(`resident notes add reopen edit versions and general-note isolation at ${width}`, async ({}, info) => {
    await page.setViewportSize({ width, height }); await page.emulateMedia({ reducedMotion: 'reduce' });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    expect((await context.request.post(`/api/caretaker-note?terrarium=${terrarium}`, { data: { date, note: 'General day note stays unchanged.' } })).status()).toBe(200);
    const general = await (await context.request.get(`/api/caretaker-note?terrarium=${terrarium}&date=${date}`)).json();
    await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`); await expect(page.locator('#app-loading-splash')).toBeHidden();
    const card = page.locator('#resident-roster .resident-card').first();
    const order = await card.evaluate(node => { const weight = node.querySelector('[data-resident-weights]'), notes = node.querySelector('[data-resident-notes]'), archive = node.querySelector('.resident-archive'); return { next: weight.nextElementSibling === notes, last: archive.parentElement.lastElementChild === archive, below: notes.getBoundingClientRect().top >= weight.getBoundingClientRect().bottom, archiveBelow: archive.getBoundingClientRect().top >= notes.getBoundingClientRect().top }; });
    expect(order).toEqual({ next: true, last: true, below: true, archiveBelow: true });
    await openNotes(); await expect(page.locator('#notes-list')).toContainText('No notes for this resident yet.'); await capture('empty', width, info);
    const original = '<img onerror="window.notesImageExecuted=true">\nSynthetic keeper text';
    await page.locator('#notes-add').click(); await expect(page.locator('#notes-add')).toBeHidden(); await expect(page.locator('#notes-text')).toBeFocused();
    await page.locator('#notes-date').fill(date); await page.locator('#notes-text').fill(original);
    const created = await saved(); expect(created).toEqual({ operation_id: expect.any(String), context_epoch: contextEpoch, date, note: original });
    await expect(page.locator('#notes-add')).toBeFocused();
    expect(created.operation_id).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    await expect(page.locator('.notes-record > .notes-text')).toHaveText(original); await expect(page.locator('#notes-list img')).toHaveCount(0);
    expect(await page.evaluate(() => window.notesImageExecuted)).toBeUndefined();
    await page.locator('.weight-dialog-header [data-notes-close]').click(); await expect(page.locator('#resident-notes-modal')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Notes for Fern', exact: true })).toBeFocused(); await openNotes();
    await page.locator('[data-notes-edit]').click(); await expect(page.locator('#notes-text')).toHaveValue(original); await expect(page.locator('#notes-date-group')).toBeHidden();
    await expect(page.locator('#notes-add')).toBeHidden(); await expect(page.locator('#notes-text')).toBeFocused();
    expect(await page.locator('#notes-editor').evaluate(node => node.getBoundingClientRect().bottom <= document.getElementById('notes-history-title').getBoundingClientRect().top)).toBe(true);
    await page.locator('[data-notes-cancel]').click(); await expect(page.locator('#notes-editor')).toBeHidden(); await expect(page.locator('[data-notes-edit]')).toBeFocused();
    await page.locator('[data-notes-edit]').click();
    await page.locator('#notes-text').fill('Adjusted the cork perch.\nRecorded its new position.'); await capture('editor', width, info);
    const revised = await saved(); expect(revised).toEqual({ operation_id: expect.any(String), context_epoch: contextEpoch, note: 'Adjusted the cork perch.\nRecorded its new position.' });
    await expect(page.locator('[data-notes-edit]')).toBeFocused();
    expect(revised.operation_id).not.toBe(created.operation_id); expect(revised).not.toHaveProperty('date');
    await expect(page.locator('.notes-edited')).toHaveText('Edited'); await page.locator('.notes-versions summary').click();
    await expect(page.locator('.notes-revision')).toHaveCount(2); await expect(page.locator('.notes-versions')).toContainText(original); await expect(page.locator('.notes-versions')).toContainText('Current version');
    await capture('versions', width, info); await expect(page.locator('#notes-list img')).toHaveCount(0);
    const notes = await (await context.request.get(noteUrl)).json(); expect(notes.items).toHaveLength(1); expect(notes.items[0].revisions).toHaveLength(2);
    expect(await (await context.request.get(`/api/caretaker-note?terrarium=${terrarium}&date=${date}`)).json()).toEqual(general);
    await page.locator('.weight-dialog-header [data-notes-close]').click();
    const baseline = await (await context.request.get(`/api/baseline?terrarium=${terrarium}`)).json();
    const archive = await context.request.post(`/api/residents/${resident}/archive?terrarium=${terrarium}`, { data: { operation_id: randomUUID(), expected_context_epoch: baseline.data.context_epoch, reason: 'rehomed', departure_date: '2026-01-04' } });
    expect(archive.status(), await archive.text()).toBe(200); await page.reload(); await openNotes(); await expect(page.locator('#notes-context')).toHaveCount(0);
    await page.locator('#notes-add').click(); await page.locator('#notes-date').fill(date); await page.locator('#notes-text').fill('An archived resident historical note.'); await saved();
    expect((await (await context.request.get(noteUrl)).json()).items).toHaveLength(2); await layout();
    expect(await (await context.request.get(`/api/caretaker-note?terrarium=${terrarium}&date=${date}`)).json()).toEqual(general); expect(errors).toEqual([]);
  });
}

async function residentCardGeometry(card, selectors) {
  return card.evaluate((node, selectors) => {
    const box = selector => {
      const element = selector ? node.querySelector(selector) : node;
      const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
      return { left, right, top, bottom, width, height, overflowX: element.scrollWidth - element.clientWidth, overflowY: element.scrollHeight - element.clientHeight };
    };
    return Object.fromEntries(Object.entries(selectors).map(([field, selector]) => [field, box(selector)]));
  }, selectors);
}

const historyActions = { measurements: '[data-resident-weights]', notes: '[data-resident-notes]' };
for (const [width, height, textScale] of [[1280, 900, 1], [1280, 900, 2], [768, 1024, 1], [390, 844, 1], [390, 844, 2], [320, 760, 1], [320, 760, 2]]) {
  test(`archived resident shows its reason before equal actions at ${width}px and ${textScale * 100}% text`, async ({}, info) => {
    const id = 'willow', name = 'Willow of the Silver Fern and Moss Hollow';
    const species = 'Luminiverdianafruticosaargentissimamontanum synthetic morph';
    const departure = '2026-01-04';
    const epoch = async () => (await (await context.request.get(`/api/baseline?terrarium=${terrarium}`)).json()).data.context_epoch;
    const created = await context.request.post(`/api/residents?terrarium=${terrarium}`, { data: {
      operation_id: randomUUID(), expected_context_epoch: await epoch(), resident: { id, name, species }, arrival_date: date
    } });
    expect(created.ok(), await created.text()).toBe(true);
    const archived = await context.request.post(`/api/residents/${id}/archive?terrarium=${terrarium}`, { data: {
      operation_id: randomUUID(), expected_context_epoch: await epoch(), reason: 'rehomed', departure_date: departure
    } });
    expect(archived.ok(), await archived.text()).toBe(true);

    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await page.evaluate(scale => { document.documentElement.style.fontSize = `${scale * 100}%`; }, textScale);
    await expect(page.locator('html')).toHaveCSS('font-size', `${textScale * 16}px`);

    const activeCard = page.locator('#resident-roster .resident-card[data-resident-id="fern"]');
    const archivedCard = page.locator(`#resident-roster-archived .resident-card[data-resident-id="${id}"]`);
    const archivedHeader = archivedCard.locator('.resident-card-header');
    await expect(archivedHeader.locator('.resident-card-title')).toHaveText(`${name} (${species})`);
    await expect(archivedCard.locator('.resident-card-header + .section-desc')).toHaveText(`Reason: Rehomed · ${date} → ${departure}`);
    const group = archivedCard.locator('.section-desc + .resident-archived-actions');
    await expect(group.getByRole('button')).toHaveCount(4);
    await page.evaluate(() => document.fonts.ready);
    const active = await residentCardGeometry(activeCard, { ...historyActions, archive: '.resident-archive', content: '.resident-card-header' });
    const history = await residentCardGeometry(archivedCard, {
      card: null, header: '.resident-card-header', title: '.resident-card-title', reason: '.section-desc', group: '.resident-archived-actions',
      legacy: '.resident-legacy-profile', reactivate: '.resident-reactivate', ...historyActions
    });
    await info.attach('resident-card-geometry', { body: JSON.stringify({ width, textScale, active, archived: history }), contentType: 'application/json' });

    expect(active.notes.top - active.measurements.bottom).toBeGreaterThan(0);
    expect(active.notes.left).toBeCloseTo(active.measurements.left, 1);
    if (width <= 600) {
      expect(active.measurements.width).toBeCloseTo(active.content.width, 1);
      expect(active.notes.width).toBeCloseTo(active.content.width, 1);
      expect(active.archive.width).toBeCloseTo(active.content.width, 1);
      expect(active.archive.top).toBeGreaterThan(active.notes.bottom);
    } else {
      expect(active.notes.width).toBeLessThan(active.measurements.width);
      expect(active.archive.top).toBeCloseTo(active.notes.top, 1);
      expect(active.archive.right).toBeCloseTo(active.content.right, 1);
    }

    expect(history.reason.top).toBeGreaterThanOrEqual(history.header.bottom);
    expect(history.group.top).toBeGreaterThan(history.reason.bottom);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (const [part, box] of Object.entries(history)) {
      expect(box.overflowX, `${part} fits horizontally`).toBeLessThanOrEqual(0);
      expect(box.overflowY, `${part} is not clipped vertically`).toBeLessThanOrEqual(1);
    }

    const buttons = [history.legacy, history.reactivate, history.measurements, history.notes];
    const gap = await group.evaluate(node => parseFloat(getComputedStyle(node).gap));
    expect(gap).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button.width).toBeGreaterThanOrEqual(44);
      expect(button.height).toBeGreaterThanOrEqual(44);
      expect(button.width).toBeCloseTo(buttons[0].width, 1);
      expect(button.height).toBeCloseTo(buttons[0].height, 1);
      expect(button.left).toBeGreaterThanOrEqual(history.card.left);
      expect(button.right).toBeLessThanOrEqual(history.card.right);
    }
    for (let i = 1; i < buttons.length; i++) {
      const previous = buttons[i - 1];
      const button = buttons[i];
      const separation = button.top === previous.top ? button.left - previous.right : button.top - previous.bottom;
      expect(separation, `gap before action ${i + 1}`).toBeCloseTo(gap, 1);
    }

    if ((textScale === 1 && [1280, 390].includes(width)) || (textScale === 2 && width === 320)) {
      const label = `archived-resident-card-${width}px-${textScale * 100}pct`;
      const reviewPath = info.outputPath(`${label}.png`);
      // Element screenshots scroll the card past the sticky header; keep that chrome out of the card crop.
      const header = page.locator('.app-header');
      const visibility = await header.evaluate(node => {
        const previous = [node.style.visibility, node.style.getPropertyPriority('visibility')];
        node.style.setProperty('visibility', 'hidden', 'important');
        return previous;
      });
      try { await archivedCard.screenshot({ path: reviewPath, animations: 'disabled' }); }
      finally { await header.evaluate((node, [value, priority]) => node.style.setProperty('visibility', value, priority), visibility); }
      await info.attach(label, { path: reviewPath, contentType: 'image/png' });
    }

    await activeCard.locator('.resident-archive').focus();
    for (const [label, titleSelector, title] of [
      [`Legacy profile for ${name}`, '#legacy-profile-modal-title', `Legacy profile — ${name}`],
      [`Reactivate ${name}`, '#resident-lifecycle-modal-title', `Reactivate ${name}`],
      [`Measurements for archived resident ${name}`, '#weight-title', `Measurements: ${name}`],
      [`Notes for ${name}`, '#notes-title', `Notes: ${name}`]
    ]) {
      const action = group.getByRole('button', { name: label, exact: true });
      await page.keyboard.press('Tab');
      await expect(action).toBeFocused();
      await expect(action).toBeInViewport({ ratio: 1 });
      await expect(action).toHaveCSS('outline-style', 'solid');
      await expect(action).toHaveCSS('outline-width', '2px');
      await page.keyboard.press('Enter');
      const heading = page.locator(titleSelector);
      await expect(heading).toBeVisible();
      await expect(heading).toHaveText(title);
      await page.keyboard.press('Escape');
      await expect(heading).toBeHidden();
      await expect(action).toBeFocused();
    }
  });
}
