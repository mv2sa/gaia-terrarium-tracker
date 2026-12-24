const { expect } = require('@playwright/test');

const warningLayouts = [[320, 568, 200], [667, 520, 200], [667, 320, 200], [667, 512, 100], [667, 513, 200]];

async function tabTo(page, selector) {
  for (let i = 0; i < 100; i++) {
    if (await page.evaluate(s => document.activeElement.matches(s), selector)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`Keyboard could not reach ${selector}`);
}

// Only observe. Native key scrolling can settle over several frames. A line
// counts only if all its text lies inside every ancestor that could clip it.
async function sample(page) {
  return page.evaluate(async () => {
    const card = document.querySelector('.system-dialog-card');
    const copy = card.querySelector('.system-dialog-copy');
    const message = card.querySelector('.system-dialog-message');
    const stack = [card, copy, message];
    let last = '', stable = 0;
    for (let i = 0; i < 60 && stable < 5; i++) {
      await new Promise(requestAnimationFrame);
      const position = stack.map(node => node.scrollTop).join();
      stable = position === last ? stable + 1 : 0;
      last = position;
    }
    const active = document.activeElement, box = active.getBoundingClientRect();
    const bounds = stack.filter(node => getComputedStyle(node).display !== 'contents' &&
      getComputedStyle(node).overflowY !== 'visible').map(node => node.getBoundingClientRect());
    const top = Math.max(0, ...bounds.map(r => r.top)), bottom = Math.min(innerHeight, ...bounds.map(r => r.bottom));
    const range = document.createRange(); range.selectNodeContents(message.querySelector('p'));
    const lines = Array.from(range.getClientRects());
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return {
      focus: active.id, ring: getComputedStyle(active).outlineStyle, field: [box.top, box.bottom],
      visible: box.top >= Math.max(0, bounds[0].top) && box.bottom <= Math.min(innerHeight, bounds[0].bottom) && active.contains(hit),
      clip: [top, bottom], lines: lines.map(r => [r.top, r.bottom]),
      readable: lines.flatMap((r, i) => r.top >= top - 1 && r.bottom <= bottom + 1 &&
        bounds.every(b => r.left >= b.left - 1 && r.right <= b.right + 1) &&
        [r.top + 1, r.bottom - 1].every(y => message.contains(document.elementFromPoint(r.left + r.width / 2, y))) ? [i] : []),
      copyOverflow: getComputedStyle(copy).overflowY,
      offsets: stack.map(node => node.scrollTop), limits: stack.map(node => node.scrollHeight - node.clientHeight),
      short: matchMedia('(max-height: 32rem)').matches, pageY: scrollY, lock: document.body.style.top
    };
  });
}

async function readWarning(page, info, phase, label) {
  const key = name => page.keyboard.press(name);
  const trace = [];
  async function observe(name, shot = false) {
    const state = await sample(page);
    trace.push({ name, ...state });
    if (shot) {
      const body = await page.screenshot({ animations: 'disabled', caret: 'hide' });
      await info.attach(`${phase}-${name}.png`, { body, contentType: 'image/png' });
    }
    return state;
  }
  try {
    const first = await observe('start', true);
    await expect(page.getByRole('region', { name: label, exact: true })).toBeFocused();
    expect(first).toMatchObject({ focus: 'system-dialog-message', ring: 'solid', visible: true, pageY: 0 });
    expect(first.readable).toContain(0);
    expect(first.offsets.slice(1)).toEqual([0, 0]);
    await key('Enter'); // Reading the warning must not activate Discard.
    const seen = new Set(first.readable);
    let state = first;
    while (state.offsets[2] < state.limits[2] - 1) {
      const prior = state.offsets[2];
      await key('ArrowDown');
      state = await observe('ArrowDown');
      expect(state.offsets[2]).toBeGreaterThan(prior);
      expect(state.offsets[1]).toBe(0);
      for (const line of state.readable) seen.add(line);
    }
    expect(seen.size).toBe(first.lines.length);
    await key('End');
    const end = await observe('end', true);
    expect(end.readable).toContain(first.lines.length - 1);
    await key('Home');
    const home = await observe('home');
    expect(home.readable).toContain(0); expect(home.offsets[2]).toBe(0);
    for (const action of ['cancel', 'confirm', 'message']) {
      await key('Tab');
      expect(await observe(action, action !== 'message')).toMatchObject({
        focus: `system-dialog-${action}`, visible: true, ring: 'solid', pageY: 0, lock: first.lock
      });
    }
  } finally {
    await info.attach(`${phase}.json`, { body: JSON.stringify(trace), contentType: 'application/json' });
  }
}

async function checkDiscardWarning(page, info, { kind, terrarium, width, height, scale }) {
  const notes = kind === 'notes', name = { notes: 'Note', weight: 'Weight', length: 'Length' }[kind];
  const label = `${name} draft discard warning`;
  const key = k => page.keyboard.press(k);
  const save = page.locator(`#${kind}-save`), prompt = page.locator('#system-dialog-modal');
  const draft = page.locator(notes ? '#notes-text' : `#${kind}-value`);
  const text = notes ? 'Synthetic retry note' : '129';
  await page.setViewportSize({ width, height }); await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.evaluate(async value => { document.documentElement.style.fontSize = `${value}%`; await document.fonts.ready; }, scale);
  const trigger = page.getByRole('button', { name: notes ? 'Notes for Fern' : 'Measurements for Fern', exact: true });
  await expect(trigger).toBeVisible();
  await tabTo(page, notes ? '[data-resident-notes="fern"]' : '[data-resident-weights="fern"]');
  await expect(trigger).toBeFocused(); await key('Enter');
  if (notes) {
    await expect(page.locator('#notes-add')).toBeEnabled(); await tabTo(page, '#notes-add'); await key('Enter');
  } else {
    await expect(page.locator('#weight-save')).toBeEnabled();
    if (kind === 'length') {
      await tabTo(page, '#weight-tab'); await key('ArrowRight'); await key('Enter');
      await expect(save).toBeEnabled(); await tabTo(page, '#length-type'); await key('ArrowDown');
      await expect(page.locator('#length-type')).toHaveValue('svl');
    }
    await tabTo(page, `#${kind}-value`);
  }
  await expect(draft).toBeFocused(); await page.keyboard.type(text); await tabTo(page, `#${kind}-save`);
  await key('Escape'); await expect(prompt).toBeVisible();
  await expect(prompt).toContainText('will be discarded');
  await readWarning(page, info, 'ordinary', label);
  await key('Escape'); await expect(save).toBeFocused(); await expect(draft).toHaveValue(text);

  const gate = Promise.withResolvers(), writes = [];
  let committedStatus;
  await page.route(`**/api/resident-${notes ? 'notes' : `${kind}s`}**`, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes.push({ url: route.request().url(), body: route.request().postData() });
    if (writes.length > 1) return route.continue();
    committedStatus = (await route.fetch()).status();
    await gate.promise; return route.abort('failed');
  });
  try {
    await key('Enter'); await expect.poll(() => committedStatus).toBe(201);
    expect(writes).toHaveLength(1);
    await key('Escape'); await expect(prompt).toBeHidden(); gate.resolve();
    await expect(save).toHaveText(/^Retry same/); await expect(save).toBeFocused();
    await key('Escape'); await expect(prompt).toContainText('exact retry information');
    await readWarning(page, info, 'uncertain', label);
    await key('End');
    await expect.poll(() => page.locator('#system-dialog-message').evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
    await key('Escape'); await expect(save).toBeFocused();
    const discard = page.locator(notes ? '[data-notes-cancel]' : `[data-${kind}-new]`);
    await key('Tab'); await expect(discard).toBeFocused(); await key('Enter');
    await expect(page.getByRole('region', { name: label })).toBeFocused();
    const reopened = await sample(page);
    await info.attach('reopen.json', { body: JSON.stringify(reopened), contentType: 'application/json' });
    expect(reopened.offsets[2]).toBe(0); expect(reopened.readable).toContain(0);
    await key('Tab'); await expect(page.locator('#system-dialog-cancel')).toBeFocused(); await key('Enter');
    await expect(discard).toBeFocused(); await expect(draft).toHaveValue(text); expect(writes).toHaveLength(1);
    await key('Shift+Tab'); await expect(save).toBeFocused();
    if (height === 512) {
      await key('Escape'); await expect(page.getByRole('region', { name: label })).toBeFocused();
      await key('Shift+Tab'); await expect(page.locator('#system-dialog-confirm')).toBeFocused(); await key('Enter');
      await expect(trigger).toBeFocused(); expect(writes).toHaveLength(1);
    } else {
      const replay = page.waitForResponse(r => r.request().method() === 'POST' && r.url() === writes[0].url);
      await key('Enter'); expect((await replay).status()).toBe(200);
      await expect(page.locator(`#${kind}-save-status`)).toContainText('saved.');
      expect(writes).toEqual([writes[0], writes[0]]);
    }
    const url = new URL(writes[0].url);
    if (kind === 'length') url.searchParams.set('series', 'svl');
    const history = await (await page.request.get(url.href)).json();
    expect(history.items).toHaveLength(1);
    expect(notes ? history.items[0].revisions : history.records).toHaveLength(1);
    expect(notes ? history.items[0].note : history.items[0].source_value).toBe(text);
  } finally { gate.resolve(); }
}

module.exports = { warningLayouts, checkDiscardWarning };
