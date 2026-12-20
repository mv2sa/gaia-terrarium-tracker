const { expect, test } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { expectMeasurementChart } = require('../smoke/measurement-chart-evidence');
const { expectVisualComparison } = require('../visual-comparison-helper');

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
      await expect(modal.locator('.weight-dialog-footer button')).toBeInViewport();
      if (state !== 'privacy') await expect(modal.locator('#weight-panel')).toBeEmpty();
      await expectVisualComparison(modal, 'visual:resident-length-review:dialog-modal', `length-${state}-${name}.png`, { animations: 'disabled' });
    }
  });
}
