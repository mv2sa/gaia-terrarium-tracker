const { randomUUID } = require('node:crypto');
const { writeFile } = require('node:fs/promises');
const { expect } = require('@playwright/test');
const { historyFocus } = require('./resident-dialog-close');
const { seedMeasurementHistory } = require('./resident-scope-focus');

const travelWidths = [568, 320, 667, 390];
const measurementFlows = ['cancel', 'open', 'submitted', 'date', 'existing', 'reload', 'close', 'tab'];
const discardFlows = { notes: ['cancel', 'replace', 'submitted', 'close'], weight: measurementFlows, length: [...measurementFlows, 'series'] };

async function openDialog(page, kind, terrarium, width) {
  const notes = kind === 'notes';
  await page.setViewportSize({ width, height: width === 390 ? 844 : width === 667 ? 320 : 240 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  if (width !== 390) await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await page.locator(notes ? '[data-resident-notes="fern"]' : '[data-resident-weights="fern"]').press('Enter');
  if (!notes) await expect(page.locator('#weight-save')).toBeEnabled();
  if (kind === 'length') {
    await page.locator('#weight-tab').press('ArrowRight'); await page.keyboard.press('Enter');
  }
  await expect(page.locator(`#${kind}-${notes ? 'add' : 'save'}`)).toBeEnabled();
  return page.locator(notes ? '#resident-notes-modal' : '#resident-weight-modal');
}

// Use the application's foreground account check. Hold the response while
// the real discard prompt opens and deliberately move focus to an action.
async function changeAccount(page, gate) {
  const pending = page.waitForRequest(r => new URL(r.url()).pathname === '/api/auth/status');
  await page.route('**/api/auth/status**', async route => {
    await gate;
    await route.fulfill({ json: { enabled: true, authenticated: true, user: { id: 'replacement', role: 'owner' } } });
  }, { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await pending;
}

async function readRegion(page, info, region, phase) {
  const sample = () => region.evaluate(async el => {
    let last = -1, stable = 0;
    for (let i = 0; i < 60 && stable < 5; i++) {
      await new Promise(requestAnimationFrame);
      stable = el.scrollTop === last ? stable + 1 : 0; last = el.scrollTop;
    }
    const box = el.getBoundingClientRect(), range = document.createRange();
    const owner = el.closest('.weight-dialog-body').getBoundingClientRect();
    const top = Math.max(0, box.top, owner.top), bottom = Math.min(innerHeight, box.bottom, owner.bottom);
    const content = el.querySelector('[role="alert"]') ? [...el.children] : [el];
    const lines = content.flatMap(node => {
      range.selectNodeContents(node);
      return Array.from(range.getClientRects()).filter(r => r.height && r.width);
    });
    return { offset: el.scrollTop, max: el.scrollHeight - el.clientHeight, count: lines.length, top, bottom,
      seen: lines.flatMap((r, i) => r.top >= top - 1 && r.bottom <= bottom + 1 &&
        el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) ? [i] : []) };
  });
  await expect(region).toBeFocused();
  expect(await historyFocus(page, info, `${phase}-start`)).toMatchObject({ visible: true, ring: 'solid', pageY: 0 });
  await page.keyboard.press('Home');
  const start = await sample(), trace = [start];
  expect(start.offset).toBe(0); expect(start.seen).toContain(0);
  while (trace.at(-1).offset < start.max - 1) {
    await page.keyboard.press('ArrowDown');
    const next = await sample();
    expect(next.offset).toBeGreaterThan(trace.at(-1).offset); trace.push(next);
  }
  await page.keyboard.press('End'); trace.push(await sample());
  await writeFile(info.outputPath(`${phase}-lines.json`), JSON.stringify(trace));
  expect(new Set(trace.flatMap(row => row.seen)).size).toBe(start.count);
  expect(trace.at(-1).seen).toContain(start.count - 1);
  expect(await historyFocus(page, info, `${phase}-end`)).toMatchObject({ visible: true, pageY: 0 });
  await page.keyboard.press('Home'); expect((await sample()).offset).toBe(0);
}

async function traverseChart(page, info, kind) {
  const chart = page.locator(`#${kind}-chart-state`);
  await expect(chart).toBeVisible();
  const overflow = await chart.evaluate(el => el.scrollHeight > el.clientHeight);
  const width = page.viewportSize().width;
  expect(overflow).toBe(width === 320 || (width === 568 && kind === 'length'));
  const tab = page.locator(`#${kind}-tab`), value = page.locator(`#${kind}-value`);
  await tab.focus();
  for (const direction of ['Tab', 'Shift+Tab']) {
    const destination = direction === 'Tab' ? value : tab;
    let stops = 0;
    for (let step = 0; step < 24; step++) {
      await page.keyboard.press(direction);
      if (await destination.evaluate(el => el === document.activeElement)) break;
      expect(await page.locator('[data-weight-close]').evaluate(el => el === document.activeElement)).toBe(false);
      if (await chart.evaluate(el => el === document.activeElement)) {
        stops++;
        if (direction === 'Tab') await readRegion(page, info, chart, 'chart');
      }
    }
    await expect(destination).toBeFocused();
    expect(stops).toBe(overflow ? 1 : 0);
  }
  if (overflow) {
    const preceding = kind === 'length' ? '#length-series' : '#weight-target-save';
    await page.locator(preceding).press('Tab'); await expect(chart).toBeFocused();
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect.poll(() => chart.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
    await page.keyboard.press('Tab'); await expect(page.locator(`[data-${kind}-correct]`)).toBeFocused();
    await page.keyboard.press('Shift+Tab'); await expect(page.locator(preceding)).toBeFocused();
    await page.setViewportSize({ width, height: 240 });
  }
}

async function checkLoadingStatus(page, info, { kind, url, terrarium, width }) {
  const verifyHistory = await seedMeasurementHistory(page, kind, url);
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  await page.route(`**/api/resident-${kind}s**`, async route => {
    started.resolve(); await gate.promise; return route.continue();
  }, { times: 1 });
  const opening = openDialog(page, kind, terrarium, width);
  try {
    await started.promise;
    await page.locator(`#${kind}-tab`).press('Tab');
    const close = page.locator('[data-weight-close]');
    await expect(width === 320 ? page.locator(`#${kind}-chart-state`) : close).toBeFocused();
    gate.resolve(); await opening;
    await expect(page.locator(`#${kind}-chart-state`)).toBeHidden();
    await expect(width === 320 ? page.locator(`#${kind}-entry-title`) : close).toBeFocused();
    expect(await historyFocus(page, info, 'populated')).toMatchObject({ visible: true, ring: 'solid', pageY: 0 });
    await verifyHistory();
  } finally { gate.resolve(); await opening; }
}

async function checkTabOrder(page, info, { kind, terrarium, width }) {
  if (kind !== 'notes' && width === 320) {
    await page.route(`**/api/resident-${kind}s**`, async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), skipped_lines: 2 } });
    });
  }
  const modal = await openDialog(page, kind, terrarium, width);
  if (kind !== 'notes') await traverseChart(page, info, kind);
  await changeAccount(page);
  await expect(modal).toContainText('Previous resident details have been cleared');
  const close = modal.locator('.btn-close'), body = modal.locator('.weight-dialog-body');
  const overflow = await body.evaluate(el => el.scrollHeight > el.clientHeight);
  expect(overflow).toBe(width === 568 || width === 320);
  await page.keyboard.press('Tab'); await expect(close).toBeFocused();
  for (const direction of ['Tab', 'Shift+Tab']) {
    await page.keyboard.press(direction);
    if (overflow) {
      await expect(body).toBeFocused();
      if (direction === 'Tab') await readRegion(page, info, body, 'notice');
      await page.keyboard.press(direction);
    }
    await expect(close).toBeFocused();
  }
  await page.keyboard.press('Escape'); await expect(modal).toHaveCount(0);
}

async function seedNotes(page, url) {
  const read = async () => (await page.request.get(url)).json();
  const { context_epoch } = await read();
  for (const date of ['2026-01-03', '2026-01-04']) {
    const response = await page.request.post(url, { data: { operation_id: randomUUID(), context_epoch, date, note: `Synthetic ${date}` } });
    expect(response.status()).toBe(201);
  }
  const prior = (await read()).items;
  expect(prior).toHaveLength(2);
  return async () => expect((await read()).items).toEqual(prior);
}

async function checkInterruptedDiscard(page, info, { kind, url, terrarium, flow, accept }) {
  const notes = kind === 'notes', length = kind === 'length';
  const verifyHistory = notes ? await seedNotes(page, url) : await seedMeasurementHistory(page, kind, url);
  const modal = await openDialog(page, kind, terrarium, 568);
  const field = name => page.locator(`#${kind}-${name}`);
  const action = name => page.locator(`[data-${kind}-${name}]`);
  if (notes) await field('add').press('Enter');
  else {
    if (['cancel', 'date', 'reload'].includes(flow)) {
      await action('correct').press('Enter'); await field('recorded-date').selectOption('2026-01-03');
      await expect(field('value')).toHaveValue('130');
    } else if (length) await field('type').selectOption('total');
    await field('value').fill('132');
  }
  await field(notes ? 'text' : 'note').fill('Synthetic change');
  const gate = Promise.withResolvers(), requests = [];
  await page.route(`**/api/resident-${notes ? 'notes' : `${kind}s`}**`, async route => {
    const method = route.request().method(); requests.push(method);
    if (flow === 'reload') {
      if (method === 'PUT') return route.fulfill({ status: 409, json: { error: 'Retry' } });
      await gate.promise; return route.fulfill({ status: 403, json: { error: 'Removed' } });
    }
    if (method !== 'GET') return route.abort('failed');
    return route.continue();
  });
  try {
    if (flow === 'submitted') {
      await field('save').press('Enter'); await expect(field('save')).toHaveText(/^Retry same/);
    }
    if (flow === 'reload') {
      await field('display-unit').selectOption(length ? 'cm' : 'kg'); await action('reload').press('Enter');
      await expect.poll(() => requests).toEqual(['PUT', 'GET']);
    } else if (flow !== 'existing') await changeAccount(page, gate.promise);

    if (flow === 'close') await page.keyboard.press('Escape');
    else if (flow === 'replace') await action('edit').first().press('Enter');
    else if (flow === 'date') await field('recorded-date').selectOption('2026-01-04');
    else if (flow === 'series') await field('series').selectOption('svl');
    else if (flow === 'open') await action('correct').press('Enter');
    else if (flow === 'tab') await page.locator(length ? '#weight-tab' : '#length-tab').press('Enter');
    else if (flow === 'existing') {
      // A pending account check would already block a submit-time date lookup.
      await field('measured').fill('2026-01-03');
      if (length) await field('save').press('Enter');
    } else await action(notes ? 'cancel' : 'new').press('Enter');

    await expect(page.locator('#system-dialog-message')).toBeFocused();
    if (flow === 'existing') await changeAccount(page, gate.promise);
    await page.keyboard.press(accept ? 'Shift+Tab' : 'Tab');
    const choice = page.locator(accept ? '#system-dialog-confirm' : '#system-dialog-cancel');
    await expect(choice).toBeFocused();
    const pending = [...requests];
    gate.resolve();
    await expect(modal).toContainText('Previous resident details have been cleared');
    await expect(modal.locator('input, textarea, select, canvas, a')).toHaveCount(0);
    await expect(modal).not.toContainText(/Synthetic|Fern/); await expect(choice).toBeFocused();
    await page.keyboard.press('Enter'); await expect(page.locator('#system-dialog-modal')).toBeHidden();
    if (flow !== 'close' || !accept) {
      const state = await historyFocus(page, info, 'loss');
      expect(state).toMatchObject({ focus: notes ? 'notes-title' : 'weight-title', visible: true, ring: 'solid' });
      await page.keyboard.press('Tab'); await expect(modal.locator('.btn-close')).toBeFocused();
      await page.keyboard.press('Escape');
    }
    await expect(modal).toHaveCount(0);
    await verifyHistory();
    expect(requests).toEqual(pending);
    expect(requests.filter(method => method !== 'GET')).toEqual(flow === 'submitted' ? ['POST'] : flow === 'reload' ? ['PUT'] : []);
  } finally { gate.resolve(); }
}

module.exports = { travelWidths, discardFlows, checkTabOrder, checkLoadingStatus, checkInterruptedDiscard };
