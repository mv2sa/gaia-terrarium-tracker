const { randomUUID } = require('crypto');
const { expect } = require('@playwright/test');
const { historyFocus } = require('./resident-dialog-close');

async function settle(page, info, gate, nested, waitForChange, switchTab) {
  const before = await historyFocus(page, info, 'pending');
  expect(before).toMatchObject({ visible: true, pageY: 0 });
  if (before.focus === 'SUMMARY') expect(before.scrollTop).toBeGreaterThan(before.viewport[1]);
  const confirm = page.locator('#system-dialog-confirm');
  const review = page.locator('#system-dialog-message');
  if (nested) {
    if (switchTab) await switchTab.press('Enter');
    else await page.keyboard.press('Escape');
    await expect(review).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(confirm).toBeFocused();
  }
  gate.resolve();
  await waitForChange();
  if (nested) {
    // The parent can change or be redacted underneath a discard prompt.
    const prompt = await historyFocus(page, info, 'confirmation');
    await expect(confirm).toBeFocused();
    expect(prompt.visible).toBe(true);
    await page.keyboard.press(switchTab ? 'Enter' : 'Escape');
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
  }
  const after = await historyFocus(page, info, 'settled');
  await page.keyboard.press('Tab');
  const tab = await historyFocus(page, info, 'tab');
  expect(after).toMatchObject({ visible: true, ring: 'solid', pageY: 0, lock: before.lock });
  expect(tab).toMatchObject({ visible: true, pageY: 0, lock: before.lock });
  return after;
}

async function checkNotesScope(page, info, { choice, id, draft }) {
  const reading = ['reload', 'confirm', 'revoke'].includes(choice);
  const nested = choice === 'confirm' || choice === 'revoke';
  const gate = Promise.withResolvers(), writes = [];
  let reads = 0;
  await page.route('**/api/resident-notes**', async route => {
    if (route.request().method() === 'GET') reads++;
    else {
      writes.push([route.request().url(), route.request().postData()]);
      if (reading) return route.fulfill({ status: 409, json: { code: 'NOTE_REVISION_CONFLICT', error: 'Unavailable' } });
      if (choice === 'replay' && writes.length === 1) return route.abort('failed');
    }
    await gate.promise;
    if (choice === 'revoke') return route.fulfill({ status: 403, json: { error: 'Access changed' } });
    if (choice === 'missing' || reading) return route.fulfill({ status: 404, json: { code: 'NOTE_RESIDENT_NOT_FOUND', error: 'Absent' } });
    const code = choice === 'workspace' || choice === 'replay' ? 'DEMO_WORKSPACE_STALE' : 'NOTE_EPOCH_CONFLICT';
    return route.fulfill({ status: 409, json: { code, error: 'Scope changed' } });
  });
  const close = page.locator('[data-notes-close]');
  try {
    await page.locator('#notes-save').press('Enter');
    if (choice === 'replay') {
      await expect(page.locator('#notes-save')).toHaveText('Retry same note');
      await page.keyboard.press('Enter');
    }
    if (reading) {
      await page.locator('[data-notes-reload-draft]').press('Enter');
      await expect.poll(() => reads).toBe(1);
    }
    await expect.poll(() => writes.length).toBe(choice === 'replay' ? 2 : 1);
    await expect(close).toBeFocused();
    if (reading || choice === 'close') {
      await page.keyboard.press('Tab');
      await expect(page.locator('#notes-search')).toBeFocused();
      if (choice === 'close') await page.keyboard.press('Shift+Tab');
    } else {
      await page.keyboard.press('Shift+Tab');
      await expect(page.locator(`[data-notes-id="${id}"] summary`)).toBeFocused();
      await page.keyboard.press('Enter');
    }
    const { focus, lock } = await settle(page, info, gate, nested, () => expect(page.locator('#notes-filters')).toBeHidden());
    const atClose = choice === 'close' || choice === 'reload';
    expect(focus).toBe(atClose ? 'BUTTON' : 'notes-title');
    await expect(atClose ? page.locator('#notes-text') : close).toBeFocused();
    await expect(page.locator('.notes-record, [data-notes-reload-draft]')).toHaveCount(0);
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('#resident-notes-modal :focus')).toHaveCount(1);
    if (choice === 'revoke') {
      await expect(page.locator('#notes-title')).toHaveText('Notes unavailable');
      await expect(page.locator('#notes-editor')).toHaveCount(0);
    } else {
      await expect(page.locator('#notes-text')).toHaveValue(draft);
      await expect(page.locator('#notes-text')).toHaveAttribute('readonly', '');
      await expect(page.locator('#notes-save')).toBeDisabled();
      await expect(page.locator('#notes-save-status')).toContainText(choice === 'replay' ? 'may already be saved' : 'Copy');
      await page.locator('#notes-editor').evaluate(form => form.requestSubmit());
    }
    await page.keyboard.press('Escape');
    if (choice !== 'revoke') await page.getByRole('button', { name: 'Discard draft', exact: true }).press('Enter');
    await expect(page.locator('#resident-notes-modal')).toHaveCount(0);
    if (choice !== 'revoke') {
      await expect(page.getByRole('button', { name: 'Notes for Fern', exact: true })).toBeFocused();
      expect(await page.evaluate(() => scrollY)).toBe(-parseFloat(lock));
    }
    expect(writes).toEqual(choice === 'replay' ? [writes[0], writes[0]] : [writes[0]]);
    expect(reads).toBe(reading ? 1 : 0);
  } finally { gate.resolve(); }
}

async function checkMeasurementScope(page, info, { kind, choice, url, open }) {
  const date = '2026-01-03', length = kind === 'length';
  const history = async () => (await page.request.get(url)).json();
  const created = await page.request.post(url, { data: {
    operation_id: randomUUID(), context_epoch: (await history()).context_epoch, measured_date: date, source_value: '130',
    ...(length ? { measurement_type: 'total', measurement_label: null, source_unit: 'mm' } : { source_unit: 'g' })
  } });
  expect(created.status()).toBe(201);
  const prior = (await history()).records;
  await page.setViewportSize({ width: 667, height: 320 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open();
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  const field = name => page.locator(`#${kind}-${name}`);
  const action = name => page.locator(`[data-${kind}-${name}]`);
  await action('correct').press('Enter');
  await field('recorded-date').selectOption(date);
  await expect(field('value')).toHaveValue('130');
  const gate = Promise.withResolvers(), requests = [];
  const revoked = choice === 'revoke' || choice === 'switch';
  const nested = choice === 'confirm' || revoked;
  await page.route(`**/api/resident-${kind}s**`, async route => {
    requests.push(route.request().method());
    if (requests.length === 1 && choice !== 'export') return route.fulfill({ status: 409, json: { error: 'Unit conflict' } });
    await gate.promise;
    if (choice === 'preference') return route.continue();
    if (revoked) return route.fulfill({ status: 403, json: { error: 'Access changed' } });
    return route.fulfill({ status: 409, json: { code: `${kind.toUpperCase()}_EPOCH_CONFLICT`, error: 'Changed' } });
  });
  try {
    if (choice === 'export') {
      await field('value').fill('131');
      await field('save').press('Enter');
      await expect(page.locator('[data-weight-close]')).toBeFocused();
      await page.keyboard.press('Shift+Tab'); // Amendments, CSV, JSON
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Shift+Tab');
      await expect(field('export-json')).toBeFocused();
    } else {
      await field('display-unit').selectOption(length ? 'cm' : 'kg');
      await expect(action('reload')).toBeVisible();
      if (choice === 'preference') {
        await field('display-unit').selectOption(length ? 'in' : 'oz');
        await action('reload').focus();
      } else await action('reload').press('Enter');
      await expect(action('reload')).toBeFocused();
    }
    const methods = choice === 'export' ? ['POST'] : ['PUT', choice === 'preference' ? 'PUT' : 'GET'];
    await expect.poll(() => requests).toEqual(methods);
    const switchTab = choice === 'switch' ? page.locator(length ? '#weight-tab' : '#length-tab') : null;
    const { focus, lock } = await settle(page, info, gate, nested, () => choice === 'export'
      ? expect(field('save-status')).toContainText('enclosure settings changed') : expect(action('reload')).toBeHidden(), switchTab);
    expect(focus).toBe(nested ? 'weight-title' : `${kind}-entry-title`);
    await expect(page.locator('[data-weight-close]')).toBeFocused();
    if (revoked) await expect(page.locator('#weight-title')).toHaveText('Measurements unavailable');
    else if (choice === 'preference') await expect(field('preference-status')).toHaveText('Saved.');
    else {
      await expect(field('save')).toBeDisabled();
      await expect(field('amendment-values')).toBeEmpty();
      await expect(field('export-json')).not.toHaveAttribute('href');
      if (choice === 'export') await expect(field('value')).toHaveValue('131');
    }
    await page.keyboard.press('Escape');
    if (!revoked && choice !== 'preference') await page.locator('#system-dialog-confirm').press('Enter');
    await expect(page.locator('#resident-weight-modal')).toHaveCount(0);
    if (!revoked) {
      await expect(page.getByRole('button', { name: 'Measurements for Fern', exact: true })).toBeFocused();
      expect(await page.evaluate(() => scrollY)).toBe(-parseFloat(lock));
    }
    expect((await history()).records).toEqual(prior);
    expect(requests).toEqual(methods);
  } finally { gate.resolve(); }
}

module.exports = { checkNotesScope, checkMeasurementScope };
