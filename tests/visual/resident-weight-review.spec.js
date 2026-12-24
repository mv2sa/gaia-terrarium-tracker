const { expect, test } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { expectMeasurementChart } = require('../smoke/measurement-chart-evidence');
const { expectVisualComparison } = require('../visual-comparison-helper');
const { expectResidentClose } = require('../helpers/resident-dialog-close');

async function stabilizeWeightTargetCapture(targets, width, info) {
  // HEAD eb28f6550dd6, with this suite's blocked-font procedure, places the
  // unchanged target section at Y=16315.890625 / 18488.515625 / 24141.15625
  // (1280/700/390px). BW-03 adds preceding examples, shifting text rasterization
  // despite identical target content/dimensions. Preserve the reference phase
  // in this capture only; no product CSS, scaling or baseline refresh is needed.
  const phase = { 1280: 0.890625, 700: 0.515625, 390: 0.15625 }[width];
  expect(phase, 'Measured weight-target baseline phase required').toBeDefined();
  const geometry = await targets.evaluate((node, phase) => {
    const before = node.getBoundingClientRect();
    const documentY = before.y + scrollY;
    node.style.position = 'relative';
    node.style.top = `${phase - (documentY % 1)}px`;
    const after = node.getBoundingClientRect();
    const afterY = after.y + scrollY;
    window.scrollTo(0, Math.floor(afterY));
    return { beforeY: documentY, afterY,
      beforeWidth: before.width, afterWidth: after.width,
      beforeHeight: before.height, afterHeight: after.height };
  }, phase);
  expect(geometry.afterWidth).toBe(geometry.beforeWidth);
  expect(geometry.afterHeight).toBe(geometry.beforeHeight);
  expect(Math.abs(geometry.afterY - geometry.beforeY)).toBeLessThan(1);
  expect(geometry.afterY % 1).toBe(phase);
  await info.attach('weight-target-clip-origin', { body: JSON.stringify(geometry), contentType: 'application/json' });
}

async function mountTargetDialog(page, state) {
  await page.evaluate(async state => {
    window.weightReview?.dispose();
    const { openWeightHistory } = await import(new URL('/app/features/weights/controller.js', location.origin).href);
    const converted = state.startsWith('converted-');
    const values = converted ? ['880.00', '920.000001', '980.00'] : ['42.50', '43.25', '44.00'];
    const grams = converted ? ['880', '920.000001', '980'] : ['42.5', '43.25', '44'];
    const items = ['2026-01-03', '2026-02-14', '2026-04-02'].map((date, index) => ({ version: 2, record_id: `synthetic-${index}`, root_record_id: `synthetic-${index}`, effective: true,
      source_value: values[index], source_unit: 'g', grams: grams[index], measured_date: date,
      entered_at: '2026-04-03T12:00:00Z', note: 'Synthetic scale reading', actor: { label: 'Keeper' } }));
    if (state === 'single-point') items.splice(1);
    const target = converted ? { lower: '880', upper: '980', unit: 'g' } : ['validation-error', 'single-point'].includes(state) ? null : state === 'equal-bounds' ? { lower: '42.50', upper: '42.500000', unit: 'g' } : { lower: '40', upper: '48.5', unit: 'g' };
    const history = { terrarium_id: 'example', resident_id: 'fern', context_epoch: 'a'.repeat(64), installation_timezone: 'UTC', preferred_unit: converted ? state.slice('converted-'.length) : 'g', target,
      items, records: items, total: items.length, revision: 'b'.repeat(64), next_offset: null, skipped_lines: 0 };
    window.weightReview = openWeightHistory({ state: { activeTerrarium: 'example' }, deps: {
      document, window, fetch: async () => ({ ok: true, status: 200, json: async () => history }),
      openModal: modal => { modal.hidden = false; }, closeModal: modal => { modal.hidden = true; }, lockBodyScroll() {}, unlockBodyScroll() {}, showConfirmDialog: async () => true
    } }, { terrarium: 'example', resident: 'fern', name: 'Fern', archived: state === 'archived-readonly' });
    document.body.classList.add('theme-wetlands');
  }, state);
  await expect(page.locator('#weight-save')).toBeEnabled();
  if (state === 'validation-error') {
    await page.locator('#weight-target-lower').fill('48.5'); await page.locator('#weight-target-upper').fill('40'); await page.locator('#weight-target-upper').press('Enter');
    await expect(page.locator('#weight-target-upper-error')).toBeVisible();
  }
}

for (const [name, width, height] of [['desktop', 1280, 900], ['mobile', 390, 844], ['narrow', 320, 760]]) {
  test(`keeper-set weight target dialog states ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height }); await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    // Presentation-only DTOs; the real-server target journey is covered in smoke.
    await page.route('**/app/**/*.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../../public', new URL(route.request().url()).pathname)) }));
    await page.route('**/vendor/chart.umd.min.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../../public/vendor/chart.umd.min.js')) }));
    await page.goto('/style-guide', { waitUntil: 'networkidle' }); await page.addScriptTag({ url: '/vendor/chart.umd.min.js' });
    const states = ['target-set', 'equal-bounds', 'archived-readonly', 'validation-error', 'single-point'];
    if (name === 'desktop') states.push('converted-oz', 'converted-lb');
    for (const state of states) {
      await mountTargetDialog(page, state);
      const modal = page.locator('#resident-weight-modal');
      if (state.startsWith('converted-')) {
        const unit = state.slice('converted-'.length), bounds = unit === 'oz' ? '31.04–34.57' : '1.94–2.161';
        await expect(page.locator('#weight-target-summary')).toHaveText(`Current keeper-set target: ${bounds} ${unit}`);
      }
      const unit = state.startsWith('converted-') ? state.slice('converted-'.length) : 'g';
      const divisor = unit === 'oz' ? 28.349523125 : unit === 'lb' ? 453.59237 : 1;
      const grams = unit === 'g' ? [42.5, 43.25, 44] : [880, 920.000001, 980];
      const labels = unit === 'oz' ? ['31.04', '32.45', '34.57'] : unit === 'lb' ? ['1.94', '2.028', '2.161'] : ['42.5', '43.25', '44'];
      const expected = ['2026-01-03', '2026-02-14', '2026-04-02'].map((date, index) => ({ date,
        title: ['Jan 3, 2026', 'Feb 14, 2026', 'Apr 2, 2026'][index], value: `${labels[index]} ${unit}`, y: grams[index] / divisor }));
      await expectMeasurementChart(page, 'weight', state === 'single-point' ? expected.slice(0, 1) : expected);
      await page.evaluate(() => { document.querySelector('.weight-dialog-body').scrollTop = 0; });
      if (width <= 600 && ['target-set', 'equal-bounds', 'single-point'].includes(state)) await page.locator('#weight-chart').scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
      expect(await modal.evaluate(node => [node, node.querySelector('.weight-dialog-card'), node.querySelector('.weight-dialog-body')].every(element => element.scrollWidth <= element.clientWidth))).toBe(true);
      await expectResidentClose(modal);
      await expectVisualComparison(modal, 'visual:resident-weight-review:target-modal', `weight-${state}-${name}.png`, { animations: 'disabled' });
    }
  });
}

for (const [name, width] of [['desktop', 1280], ['tablet', 700], ['mobile', 390]]) {
  test(`resident weight style-guide review capture ${name}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    const section = page.locator('[aria-labelledby="sg-weight-title"]');
    await expect(section.getByRole('button', { name: 'Refresh', exact: true })).toHaveCount(0);
    await expect(section.getByRole('button', { name: 'Retry loading', exact: true })).toBeVisible();
    await expect(section.getByRole('button', { name: 'Cancel correction', exact: true })).toBeVisible();
    await expect(section.getByRole('button', { name: 'Close measurements', exact: true })).toHaveText('×');
    expect(await section.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await section.screenshot({ path: info.outputPath(`resident-weight-review-${name}.png`), animations: 'disabled' });
    const targets = page.locator('[aria-labelledby="sg-weight-targets-title"]');
    expect(await targets.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await stabilizeWeightTargetCapture(targets, width, info);
    await page.mouse.move(0, 0);
    await expectVisualComparison(targets, 'visual:resident-weight-review:targets-section', `weight-target-style-guide-${name}.png`, { animations: 'disabled' });
  });

  test(`resident weight actual dialog states ${name}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    // Exact committed modules on the isolated style-guide server only. This is
    // presentation evidence with synthetic DTOs, not real-API acceptance.
    await page.route('**/app/**/*.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../../public', new URL(route.request().url()).pathname)) }));
    await page.route('**/vendor/chart.umd.min.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../../public/vendor/chart.umd.min.js')) }));
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    await page.addScriptTag({ url: '/vendor/chart.umd.min.js' });
    await page.evaluate(async () => {
      const { openWeightHistory } = await import(new URL('/app/features/weights/controller.js', window.location.origin).href);
      const items = ['2026-01-03', '2026-02-14', '2026-04-02'].map((date, index) => ({ version: 2, record_id: `synthetic-${index}`, root_record_id: `synthetic-${index}`, effective: true, source_value: ['42.50', '43.25', '44.00'][index], source_unit: 'g', grams: ['42.5', '43.25', '44'][index], measured_date: date, entered_at: '2026-04-03T12:00:00Z', note: 'Synthetic scale reading', actor: { label: 'Keeper' } }));
      const history = { terrarium_id: 'example', resident_id: 'fern', context_epoch: 'a'.repeat(64), installation_timezone: 'UTC', preferred_unit: 'g', target: null, items, records: items, total: 3, revision: 'b'.repeat(64), next_offset: null, skipped_lines: 0 };
      window.weightReview = openWeightHistory({ state: { activeTerrarium: 'example' }, deps: {
        document, window, fetch: async (url, options) => {
          if (options.method === 'POST') return new Promise(() => {});
          const date = new URL(url, location.href).searchParams.get('measured_date');
          const data = date ? { ...history, measured_date: date, items: items.filter(item => item.measured_date === date), records: items.filter(item => item.measured_date === date) } : history;
          return { ok: true, status: 200, json: async () => data };
        }, openModal: modal => { modal.hidden = false; }, closeModal: modal => { modal.hidden = true; }, lockBodyScroll() {}, unlockBodyScroll() {}, showConfirmDialog: async () => true
      } }, { terrarium: 'example', resident: 'fern', name: 'Fern' });
      document.body.classList.add('theme-wetlands');
    });
    const modal = page.locator('#resident-weight-modal');
    await expect(page.locator('#weight-save')).toBeEnabled();
    await page.locator('[data-weight-correct]').click();
    await page.locator('#weight-recorded-date').selectOption('2026-01-03');
    await expect(page.locator('#weight-value')).toHaveValue('42.50');
    const capture = async state => {
      await page.evaluate(() => { document.querySelector('.weight-dialog-body').scrollTop = 0; });
      await page.mouse.move(0, 0);
      expect(await modal.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await expectResidentClose(modal);
      if (width <= 600 && state !== 'privacy') {
        const geometry = await modal.evaluate(node => {
          const box = selector => node.querySelector(selector).getBoundingClientRect();
          const close = box('[data-weight-close]'), json = box('#weight-export-json'), csv = box('#weight-export-csv');
          return { left: [box('#weight-title').left, json.left, csv.left], right: [close.right, json.right, csv.right] };
        });
        expect(Math.max(...geometry.left) - Math.min(...geometry.left)).toBeLessThanOrEqual(1);
        expect(Math.max(...geometry.right) - Math.min(...geometry.right)).toBeLessThanOrEqual(1);
        await info.attach(`${state}-edges`, { body: JSON.stringify(geometry), contentType: 'application/json' });
      } else {
        await expect(modal.locator('.weight-history-actions a')).toHaveCount(state === 'privacy' ? 0 : 2);
      }
      await expectVisualComparison(modal, 'visual:resident-weight-review:actual-modal', `weight-${state}-${name}.png`, { animations: 'disabled' });
    };
    await expect(page.locator('#weight-draft-status')).toBeHidden(); await capture('clean');
    await page.locator('#weight-amendments summary').click();
    await page.locator('#weight-value').focus();
    await expect(page.locator('#weight-value')).toBeInViewport();
    await page.evaluate(() => { document.querySelector('.weight-dialog-body').scrollTop = document.querySelector('.weight-dialog-body').scrollHeight; });
    await page.mouse.move(0, 0);
    await expectResidentClose(modal);
    await expectVisualComparison(modal, 'visual:resident-weight-review:date-details-modal', `weight-date-details-${name}.png`, { animations: 'disabled' });
    await page.locator('#weight-value').fill('43.50'); await expect(page.locator('#weight-draft-status')).toHaveText('Unsaved weight changes'); await capture('dirty');
    await page.locator('#weight-save').click(); await expect(page.locator('#weight-draft-status')).toHaveText('Saving…'); await capture('saving');
    await page.evaluate(() => window.weightReview.invalidate()); await capture('privacy');
  });
}
