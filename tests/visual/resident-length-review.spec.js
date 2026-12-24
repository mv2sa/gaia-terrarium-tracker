const { expect, test } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { expectMeasurementChart } = require('../smoke/measurement-chart-evidence');
const { expectVisualComparison } = require('../visual-comparison-helper');
const { expectResidentClose } = require('../helpers/resident-dialog-close');

async function mount(page, state) {
  await page.evaluate(async state => {
    window.lengthReview?.dispose();
    const { openWeightHistory } = await import(new URL('/app/features/weights/controller.js', location.origin).href);
    const rows = ['2026-01-03', '2026-02-14', '2026-04-02'].map((date, index) => ({ version: 1, record_id: `synthetic-${index}`, root_record_id: `synthetic-${index}`, effective: true,
      source_value: ['000120.500000', '125.25', '130.00'][index], source_unit: 'mm', millimetres: ['120.5', '125.25', '130'][index], measured_date: date, measurement_type: 'svl', measurement_label: null, series_key: 'svl',
      entered_at: '2026-04-03T12:00:00Z', note: 'Synthetic ruler reading', actor: { label: 'Keeper' } }));
    rows.push({ ...rows[0], record_id: 'synthetic-width', root_record_id: 'synthetic-width', source_value: '00024.500000', millimetres: '24.5', measurement_type: 'other', measurement_label: 'Shell width', series_key: 'other:Shell width' });
    rows.push({ ...rows[0], record_id: 'synthetic-height', root_record_id: 'synthetic-height', source_value: '14.50', millimetres: '14.5', measurement_type: 'other', measurement_label: 'Shell height', series_key: 'other:Shell height' });
    if (state === 'total') rows.push(...rows.slice(0, 3).map((row, index) => ({ ...row, record_id: `synthetic-total-${index}`, root_record_id: `synthetic-total-${index}`,
      source_value: ['000240.500000', '245.25', '250.00'][index], millimetres: ['240.5', '245.25', '250'][index], measurement_type: 'total', series_key: 'total' })));
    const shared = { terrarium_id: 'example', resident_id: 'fern', context_epoch: 'a'.repeat(64), installation_timezone: 'UTC', revision: 'b'.repeat(64), next_offset: null, skipped_lines: 0 };
    const series = [...new Set(rows.map(row => row.series_key))].map(key => {
      const records = rows.filter(row => row.series_key === key);
      return { series_key: key, measurement_type: records[0].measurement_type, measurement_label: records[0].measurement_label, total: records.length, bounds: { first: records[0].measured_date, last: records.at(-1).measured_date } };
    });
    window.lengthReview = openWeightHistory({ state: { activeTerrarium: 'example' }, deps: { document, window,
      fetch: async (path, options = {}) => {
        if (options.method === 'POST') {
          if (state === 'saving') return new Promise(() => {});
          return { ok: false, status: state === 'capacity' ? 413 : 503, json: async () => ({ code: state === 'capacity' ? 'LENGTH_LEDGER_CAPACITY' : 'LENGTH_LEDGER_UNAVAILABLE', error: 'The request could not be completed.' }) };
        }
        const url = new URL(path, location.origin);
        if (url.pathname.startsWith('/api/resident-weights')) return { ok: true, status: 200, json: async () => ({ ...shared, preferred_unit: 'g', target: null, items: [], records: [], total: 0, bounds: null }) };
        const selected = url.searchParams.get('series'), date = url.searchParams.get('measured_date');
        const items = selected ? rows.filter(row => row.series_key === selected && (!date || row.measured_date === date)) : [];
        return { ok: true, status: 200, json: async () => ({ ...shared, preferred_unit: state === 'converted-in' ? 'in' : 'mm', series, series_key: selected,
          items, records: items, total: items.length, bounds: items.length ? { first: items[0].measured_date, last: items.at(-1).measured_date } : null, ...(date ? { measured_date: date } : {}) }) };
      }, openModal: modal => { modal.hidden = false; }, closeModal: modal => { modal.hidden = true; }, lockBodyScroll() {}, unlockBodyScroll() {}, showConfirmDialog: async () => true
    } }, { terrarium: 'example', resident: 'fern', name: 'Fern' });
    document.body.classList.add('theme-wetlands');
  }, state);
  await expect(page.locator('#weight-save')).toBeEnabled();
  await page.locator('#length-tab').click(); await expect(page.locator('#length-save')).toBeEnabled();
  await expect(page.locator('#length-series')).toHaveValue('total'); await expect(page.locator('#length-type')).toHaveValue('');
  await expect(page.locator('#length-series option[value=""]')).toHaveCount(0);
  await expect(page.locator('#length-type option[value=""]')).toHaveText('Choose a measurement type');
  if (state === 'blank') await expect(page.locator('#length-chart-state')).toHaveText('No Total Length measurements recorded yet.');
  if (!['blank', 'total'].includes(state)) {
    await page.locator('#length-series').selectOption(state === 'other' ? 'other:Shell width' : 'svl');
    await expect(page.locator('#length-accessible-values li')).toHaveCount(state === 'other' ? 1 : 3);
  }
  if (['correction', 'other'].includes(state)) {
    await page.locator('[data-length-correct]').click(); await page.locator('#length-recorded-date').selectOption('2026-01-03');
    await expect(page.locator('#length-value')).toHaveValue(state === 'other' ? '00024.500000' : '000120.500000');
    await page.locator('#length-amendments summary').click();
  }
  if (['entry', 'saving', 'retry', 'capacity'].includes(state)) {
    await page.locator('#length-type').selectOption('other'); await page.locator('#length-label').fill('Tail span');
    await page.locator('#length-value').fill('00012.500000'); await page.locator('#length-unit').selectOption('cm'); await page.locator('#length-measured').fill('2026-04-03');
    if (state !== 'entry') {
      await page.locator('#length-save').click(); await expect(page.locator('#length-save')).toHaveText(state === 'capacity' ? 'Not saved' : 'Retry same length');
      await expect(page.locator('#weight-draft-status')).toHaveText(state === 'saving' ? 'Saving…' : state === 'retry' ? 'Save unconfirmed' : 'Unsaved length changes');
    }
  }
  if (state === 'privacy') await page.evaluate(() => window.lengthReview.invalidate());
}

for (const [name, width, height] of [['desktop', 1280, 900], ['mobile', 390, 844], ['narrow', 320, 760]]) {
  test(`resident length dialog states ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height }); await page.emulateMedia({ reducedMotion: 'reduce' });
    // Keep the original synthetic entry day stable without pausing browser timers.
    await page.clock.setFixedTime(new Date('2026-10-02T12:00:00Z'));
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    // Presentation-only synthetic DTOs; resident-lengths smoke uses the composed real API.
    await page.route('**/app/**/*.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../../public', new URL(route.request().url()).pathname)) }));
    await page.route('**/vendor/chart.umd.min.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../../public/vendor/chart.umd.min.js')) }));
    await page.goto('/style-guide', { waitUntil: 'networkidle' }); await page.addScriptTag({ url: '/vendor/chart.umd.min.js' });
    const modal = page.locator('#resident-weight-modal');
    for (const state of ['blank', 'total', 'svl', 'converted-in', 'entry', 'correction', 'other', 'saving', 'retry', 'capacity', 'privacy']) {
      await mount(page, state);
      if (!['blank', 'privacy'].includes(state)) {
        const converted = state === 'converted-in';
        const expected = state === 'other' ? [{ date: '2026-01-03', title: 'Jan 3, 2026', value: '24.5 mm', y: 24.5 }]
          : ['2026-01-03', '2026-02-14', '2026-04-02'].map((date, index) => ({ date, title: ['Jan 3, 2026', 'Feb 14, 2026', 'Apr 2, 2026'][index],
            value: converted ? `${['4.744', '4.931', '5.118'][index]} in` : `${(state === 'total' ? ['240.5', '245.25', '250'] : ['120.5', '125.25', '130'])[index]} mm`, y: (state === 'total' ? [240.5, 245.25, 250] : [120.5, 125.25, 130])[index] / (converted ? 25.4 : 1) }));
        await expectMeasurementChart(page, 'length', expected);
        if (state === 'other') {
          await page.locator('#length-chart').scrollIntoViewIfNeeded(); await page.mouse.move(0, 0);
          await expectVisualComparison(page.locator('#length-chart'), 'visual:resident-length-review:single-point-chart', `length-single-point-${name}.png`, { animations: 'disabled' });
        }
      }
      await page.evaluate(state => { const body = document.querySelector('.weight-dialog-body'); body.scrollTop = ['entry', 'correction', 'other', 'saving', 'retry', 'capacity'].includes(state) ? body.scrollHeight : 0; }, state);
      await page.mouse.move(0, 0);
      expect(await modal.evaluate(node => [node, node.querySelector('.weight-dialog-card'), node.querySelector('.weight-dialog-body')].every(element => element.scrollWidth <= element.clientWidth))).toBe(true);
      await expectResidentClose(modal);
      if (state !== 'privacy') await expect(modal.locator('#weight-panel')).toBeEmpty();
      await expectVisualComparison(modal, 'visual:resident-length-review:dialog-modal', `length-${state}-${name}.png`, { animations: 'disabled' });
    }
  });
}

const LONG_RESIDENT_NAME = 'Bartholomew Maximillian Featherstonehaugh Cloud-Forest Gecko III';

async function prepareResidentDialogPage(page, viewport) {
  await page.setViewportSize(viewport);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.setFixedTime(new Date('2026-10-02T12:00:00Z'));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
  await page.route('**/app/**/*.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../../public', new URL(route.request().url()).pathname)) }));
  await page.route('**/components.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../../public/components.js')) }));
  await page.route('**/vendor/chart.umd.min.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../../public/vendor/chart.umd.min.js')) }));
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  await page.addScriptTag({ url: '/vendor/chart.umd.min.js' });
  await page.evaluate(async () => {
    const { lockBodyScroll, unlockBodyScroll } = await import('/app/core/ui-primitives.js');
    // Keep a scrollable background independent of the guide's animated examples.
    const background = document.createElement('main');
    background.style.height = '3000px';
    document.body.replaceChildren(background);
    window.residentLocks = { lockBodyScroll, unlockBodyScroll };
    window.residentWrites = [];
  });
}

async function setDialogViewport(page, viewport, scale) {
  await page.setViewportSize(viewport);
  await page.evaluate(async size => {
    document.documentElement.style.fontSize = `${size * 100}%`;
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(resolve));
    await new Promise(resolve => requestAnimationFrame(resolve));
    // Establish the background position after reflow, before the production body lock.
    window.scrollTo({ top: 200, behavior: 'instant' });
  }, scale);
  expect(await page.evaluate(() => window.scrollY)).toBe(200);
}

async function rejectByKeyboard(page, submit, invalid) {
  await page.locator(submit).focus();
  await page.keyboard.press('Enter');
  // No driver scrolling: inspect the browser's own focus and the locked page first.
  const field = page.locator(invalid);
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport({ ratio: 0.9 });
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  expect(await page.evaluate(() => [window.scrollY, document.body.style.top, window.residentWrites])).toEqual([0, '-200px', []]);
}

async function openMeasurementsDialog(page, residentName) {
  await page.evaluate(async name => {
    window.ms31Measurements?.dispose();
    const { openWeightHistory } = await import(new URL('/app/features/weights/controller.js', location.origin).href);
    const shared = { terrarium_id: 'example', resident_id: 'res-ms31', context_epoch: 'a'.repeat(64), installation_timezone: 'UTC', revision: 'b'.repeat(64), next_offset: null, skipped_lines: 0 };
    window.ms31Measurements = openWeightHistory({
      state: { activeTerrarium: 'example' },
      deps: {
        document,
        window,
        fetch: async (path, options = {}) => {
          if (options.method && options.method !== 'GET') window.residentWrites.push(options.method);
          const url = new URL(path, location.origin);
          if (options.method === 'POST') {
            window.submissions.push({ path, body: options.body });
            await new Promise(resolve => { window.releaseMeasurement = resolve; });
            return { ok: false, status: 503, json: async () => ({ error: 'Acknowledgement unavailable' }) };
          }
          const measured = url.searchParams.get('measured_date');
          if (url.pathname.startsWith('/api/resident-weights')) {
            return { ok: true, status: 200, json: async () => ({ ...shared, measured_date: measured, preferred_unit: 'g', target: null, items: [], records: [], total: 0, bounds: null }) };
          }
          const selected = url.searchParams.get('series');
          return { ok: true, status: 200, json: async () => ({ ...shared, measured_date: measured, preferred_unit: 'mm', series: [], series_key: selected, items: [], records: [], total: 0, bounds: null }) };
        },
        openModal: modal => { modal.hidden = false; },
        closeModal: modal => { modal.hidden = true; },
        ...window.residentLocks,
        showConfirmDialog: async () => true
      }
    }, { terrarium: 'example', resident: 'res-ms31', name });
  }, residentName);
}

async function openNotesDialog(page, residentName) {
  await page.evaluate(async name => {
    window.ms31Notes?.dispose();
    const { openResidentNotes } = await import(new URL('/app/features/resident-notes/controller.js', location.origin).href);
    const data = { terrarium_id: 'example', resident_id: 'res-ms31', context_epoch: 'a'.repeat(64), installation_timezone: 'UTC', items: [], unavailable: [], skipped_lines: 0 };
    window.ms31Notes = openResidentNotes({
      state: { activeTerrarium: 'example' },
      deps: {
        document,
        window,
        fetch: async (path, options = {}) => {
          if (options.method && options.method !== 'GET') window.residentWrites.push(options.method);
          return { ok: true, status: 200, json: async () => data };
        },
        openModal: modal => { modal.hidden = false; },
        closeModal: modal => { modal.hidden = true; },
        ...window.residentLocks,
        showConfirmDialog: async () => true,
        formatWeightTime: () => 'Oct 2, 2026, 12:00 PM UTC'
      }
    }, { terrarium: 'example', resident: 'res-ms31', name });
  }, residentName);
}

async function expectElementReachableInViewport(locator, label) {
  await locator.scrollIntoViewIfNeeded();
  const state = await locator.evaluate(node => {
    const rect = node.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    return {
      rect: rect.toJSON(),
      viewport: { width: window.innerWidth, height: window.innerHeight },
      hitsSelf: Boolean(hit && (hit === node || node.contains(hit)))
    };
  });
  expect(state.rect.top, `${label}: top inside viewport`).toBeGreaterThanOrEqual(0);
  expect(state.rect.bottom, `${label}: bottom inside viewport`).toBeLessThanOrEqual(state.viewport.height + 1);
  expect(state.rect.left, `${label}: left inside viewport`).toBeGreaterThanOrEqual(0);
  expect(state.rect.right, `${label}: right inside viewport`).toBeLessThanOrEqual(state.viewport.width + 1);
  expect(state.hitsSelf, `${label}: element receives pointer hit`).toBe(true);
}

test.describe('resident dialogs stay scrollable, editable and closable in landscape and enlarged text (MS-31)', () => {
  const matrix = [[1280, 900], [844, 390], [667, 320], [390, 844]].flatMap(([width, height]) =>
    [1, 2].flatMap(scale => [LONG_RESIDENT_NAME, 'Fern'].map(name => ({
      label: `${width}×${height} · ${scale * 100}% · ${name}`, viewport: { width, height }, scale, name
    }))));

  test('invalid weight target receives visible focus without manual scrolling', async ({ page }) => {
    await prepareResidentDialogPage(page, { width: 667, height: 320 });
    await setDialogViewport(page, { width: 667, height: 320 }, 2);
    await openMeasurementsDialog(page, LONG_RESIDENT_NAME);
    const upper = page.locator('#weight-target-upper');
    await upper.fill('35');
    await rejectByKeyboard(page, '#weight-target-save', '#weight-target-lower');
    await expect(upper).toHaveValue('35');
    await page.locator('#weight-target-lower').fill('20');
    await expect(page.locator('#weight-target-lower')).not.toHaveAttribute('aria-invalid', 'true');
    await page.locator('#resident-weight-modal').getByRole('button', { name: 'Close measurements' }).press('Enter');
    await expect(page.locator('#resident-weight-modal')).toBeHidden();
    expect(await page.evaluate(() => window.scrollY)).toBe(200);
  });

  for (const kind of ['weight', 'length']) {
    test(`${kind} keyboard submit keeps Close visible and respects a deliberate move during retry`, async ({ page }) => {
      const viewport = { width: 667, height: 320 };
      await prepareResidentDialogPage(page, viewport);
      await setDialogViewport(page, viewport, 2);
      await page.evaluate(() => { window.submissions = []; });
      await openMeasurementsDialog(page, LONG_RESIDENT_NAME);
      await expect(page.locator('#weight-save')).toBeEnabled();
      if (kind === 'length') {
        await page.locator('#length-tab').click();
        await page.locator('#length-type').selectOption('svl');
      }
      const modal = page.locator('#resident-weight-modal');
      const save = page.locator(`#${kind}-save`);
      await page.locator(`#${kind}-value`).fill('27.50');
      await save.press('Enter');
      await expect(page.locator('#weight-draft-status')).toHaveText('Saving…');
      const close = await expectResidentClose(modal);
      await expect(close).toBeFocused();
      await expect(close).toHaveCSS('outline-style', 'solid');
      await page.keyboard.press('Enter');
      await expect(modal).toBeVisible();
      await page.evaluate(() => window.releaseMeasurement());
      await expect(page.locator('#weight-draft-status')).toHaveText('Save unconfirmed');
      await expect(save).toHaveText(`Retry same ${kind}`);
      await expect(save).toBeFocused();
      await expect(save).toBeInViewport({ ratio: 0.95 });
      await expectResidentClose(modal);
      const writes = await page.evaluate(() => window.submissions);
      expect(writes).toHaveLength(1);
      await page.keyboard.press('Enter');
      await expect(page.locator('#weight-draft-status')).toHaveText('Saving…');
      await expect(close).toBeFocused();
      await page.keyboard.press('Tab');
      const tab = page.locator(`#${kind}-tab`);
      await expect(tab).toBeFocused();
      await page.evaluate(() => window.releaseMeasurement());
      await expect(page.locator('#weight-draft-status')).toHaveText('Save unconfirmed');
      await expect(tab).toBeFocused();
      await expect(tab).toBeInViewport();
      await expectResidentClose(modal);
      expect(await page.evaluate(() => window.submissions)).toEqual([writes[0], writes[0]]);
      await page.keyboard.press('Escape');
      await expect(modal).toBeHidden();
      expect(await page.evaluate(() => window.scrollY)).toBe(200);
    });
  }

  test('Close keeps its ring and hit area at every scroll depth and through live rotation', async ({ page }) => {
    await prepareResidentDialogPage(page, { width: 390, height: 844 });
    for (const notes of [false, true]) {
      await setDialogViewport(page, { width: 390, height: 844 }, 2);
      if (notes) await openNotesDialog(page, LONG_RESIDENT_NAME);
      else await openMeasurementsDialog(page, LONG_RESIDENT_NAME);
      const modal = page.locator(notes ? '#resident-notes-modal' : '#resident-weight-modal');
      const body = modal.locator('.weight-dialog-body');
      await expect(modal.locator('h2')).toBeFocused();
      await page.keyboard.press('Tab');
      const close = await expectResidentClose(modal);
      for (const viewport of [{ width: 390, height: 844 }, { width: 667, height: 320 }, { width: 844, height: 390 }]) {
        await page.setViewportSize(viewport);
        for (const ratio of [0, 0.5, 1]) {
          await body.evaluate((node, ratio) => { node.scrollTop = (node.scrollHeight - node.clientHeight) * ratio; }, ratio);
          await expectResidentClose(modal);
          await expect(close).toBeFocused();
          await expect(close).toHaveCSS('outline-style', 'solid');
          expect(await body.evaluate(node => node.scrollTop / (node.scrollHeight - node.clientHeight))).toBeCloseTo(ratio, 2);
        }
      }
      await close.click({ position: { x: 40, y: 40 } });
      await expect(modal).toBeHidden();
      expect(await page.evaluate(() => window.scrollY)).toBe(200);
    }
  });

  test('Measurements reaches identity, tabs, validation, editing and top-right Close', async ({ page }) => {
    await prepareResidentDialogPage(page, { width: 667, height: 320 });
    for (const item of matrix) {
      await setDialogViewport(page, item.viewport, item.scale);
      await openMeasurementsDialog(page, item.name);

      const modal = page.locator('#resident-weight-modal');
      await expect(modal).toBeVisible();
      await expect(page.locator('#weight-save')).toBeEnabled();
      await expect(page.locator('#weight-title')).toContainText(item.name);

      const layout = await modal.evaluate(root => {
        const dialog = root.querySelector('.weight-dialog-card');
        const body = root.querySelector('.weight-dialog-body');
        return {
          cardOverflowY: getComputedStyle(dialog).overflowY,
          bodyOverflowY: getComputedStyle(body).overflowY,
          cardRect: dialog.getBoundingClientRect().toJSON(),
          horizontalFit: [root, dialog, body].every(el => el.scrollWidth <= el.clientWidth + 1),
          viewportHeight: window.innerHeight
        };
      });
      expect(layout.horizontalFit, `${item.label}: no horizontal overflow`).toBe(true);
      expect(layout.cardRect.bottom, `${item.label}: card stays within viewport height`).toBeLessThanOrEqual(layout.viewportHeight + 1);
      expect(layout.cardOverflowY, `${item.label}: stable card`).toBe('hidden');
      expect(layout.bodyOverflowY, `${item.label}: one scrolling body`).toBe('auto');

      await expectResidentClose(modal);
      await expectElementReachableInViewport(page.locator('#length-tab'), `${item.label}: Length tab`);
      await page.locator('#length-tab').click();
      await expect(page.locator('#length-tab')).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('#length-save')).toBeEnabled();

      // Trigger validation focus and verify the focused invalid control stays reachable.
      await rejectByKeyboard(page, '#length-save', '#length-value');
      await expect(page.locator('#length-type')).toHaveAttribute('aria-invalid', 'true');
      await expectElementReachableInViewport(page.locator('#length-value'), `${item.label}: focused invalid value field`);
      await expectElementReachableInViewport(page.locator('#length-type'), `${item.label}: invalid type field`);

      // Edit fields inside the dialog.
      await page.locator('#length-type').selectOption('svl');
      await page.locator('#length-value').scrollIntoViewIfNeeded();
      await page.locator('#length-value').fill('128.5');
      await page.locator('#length-measured').scrollIntoViewIfNeeded();
      await page.locator('#length-measured').fill('2026-04-03');
      await expect(page.locator('#length-value')).toHaveValue('128.5');
      await expect(page.locator('#length-measured')).toHaveValue('2026-04-03');

      await modal.locator('.weight-dialog-body').evaluate(body => { body.scrollTop = body.scrollHeight; });
      const close = await expectResidentClose(modal);
      await close.click({ position: { x: 4, y: 4 } });
      await expect(modal).toBeHidden();
      expect(await page.evaluate(() => window.scrollY)).toBe(200);
    }
  });

  test('Notes reaches identity, Add note, validation, editing and top-right Close', async ({ page }) => {
    await prepareResidentDialogPage(page, { width: 667, height: 320 });
    for (const item of matrix) {
      await setDialogViewport(page, item.viewport, item.scale);
      await openNotesDialog(page, item.name);

      const modal = page.locator('#resident-notes-modal');
      await expect(modal).toBeVisible();
      await expect(page.locator('#notes-add')).toBeEnabled();
      await expect(page.locator('#notes-title')).toContainText(item.name);

      const layout = await modal.evaluate(root => {
        const dialog = root.querySelector('.weight-dialog-card');
        const body = root.querySelector('.weight-dialog-body');
        return {
          cardOverflowY: getComputedStyle(dialog).overflowY,
          bodyOverflowY: getComputedStyle(body).overflowY,
          cardRect: dialog.getBoundingClientRect().toJSON(),
          horizontalFit: [root, dialog, body].every(el => el.scrollWidth <= el.clientWidth + 1),
          viewportHeight: window.innerHeight
        };
      });
      expect(layout.horizontalFit, `${item.label}: Notes horizontal fit`).toBe(true);
      expect(layout.cardRect.bottom, `${item.label}: Notes card fits viewport`).toBeLessThanOrEqual(layout.viewportHeight + 1);
      expect(layout.cardOverflowY, `${item.label}: stable Notes card`).toBe('hidden');
      expect(layout.bodyOverflowY, `${item.label}: one scrolling Notes body`).toBe('auto');

      await expectResidentClose(modal);
      await expectElementReachableInViewport(page.locator('#notes-add'), `${item.label}: Add note button`);
      await page.locator('#notes-add').click();
      await expect(page.locator('#notes-editor')).toBeVisible();

      const date = page.locator('#notes-date');
      await date.fill('');
      await page.locator('#notes-text').fill('Retain this draft');
      await rejectByKeyboard(page, '#notes-save', '#notes-date');
      await expect(page.locator('#notes-text')).toHaveValue('Retain this draft');
      await date.fill('2026-04-03');
      await expect(date).not.toHaveAttribute('aria-invalid', 'true');

      // Trigger validation on empty note text and confirm focused field stays reachable.
      await page.locator('#notes-text').fill('');
      await rejectByKeyboard(page, '#notes-save', '#notes-text');
      await expectElementReachableInViewport(page.locator('#notes-text'), `${item.label}: focused invalid note field`);

      await page.locator('#notes-text').fill('Observed basking under canopy lamp.');
      await expect(page.locator('#notes-text')).not.toHaveAttribute('aria-invalid', 'true');
      await expect(page.locator('#notes-text')).toHaveValue('Observed basking under canopy lamp.');
      await expect(date).toHaveValue('2026-04-03');

      await modal.locator('.weight-dialog-body').evaluate(body => { body.scrollTop = body.scrollHeight; });
      const close = await expectResidentClose(modal);
      await close.press('Enter');
      await expect(modal).toBeHidden();
      expect(await page.evaluate(() => window.scrollY)).toBe(200);
    }
  });
});
