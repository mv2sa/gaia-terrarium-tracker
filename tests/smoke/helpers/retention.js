const { expect } = require('@playwright/test');
const { startWeightFixture } = require('../ex04-fixture');
const { preview, sensorPreview, outcome } = require('../../helpers/retention-ui');

async function withOwner(browser, run) {
  const fixture = await startWeightFixture({ experimentalFeatures: true });
  let context;
  try {
    context = await browser.newContext({ baseURL: fixture.baseURL });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    const state = { calls: [] };
    await page.route('**/api/backup/retention/**', route => {
      const req = route.request();
      const endpoint = req.url().split('/').pop();
      const body = req.postDataJSON();
      state.calls.push({ endpoint, body });
      if (state.failure) return route.fulfill(state.failure);
      if (endpoint === 'preview') return route.fulfill({ json: preview(body, state.blocked) });
      if (endpoint === 'sensor-preview') return route.fulfill({ json: sensorPreview(body) });
      if (endpoint === 'apply') {
        const result = outcome(body);
        if (state.partial) {
          result.status = 'partial_failure';
          result.totals.deleted_points = 1;
          result.totals.failed_points = 1;
          result.totals.reclaimed_bytes = 8192;
          result.scopes[0].deleted_points.pop();
          result.scopes[0].failed_points.push({ point_id: 'spring', error_code: 'BACKUP_RETENTION_DISK_FULL',
            receipt_unlinked: true, mutation_uncertain: true });
          return route.fulfill({ status: 507, json: { code: 'BACKUP_RETENTION_DISK_FULL', partial_apply: result } });
        }
        return route.fulfill({ json: result });
      }
      if (endpoint === 'reconcile') return route.fulfill({ json: { ok: true, reconciled_count: 0, remaining_in_progress: 0, reconciled: [] } });
      return route.abort();
    });
    await page.goto('/login');
    await page.locator('#setupToken').fill(await fixture.command('token'));
    await page.locator('#username').fill('RetentionOwner');
    await page.locator('#email').fill('retention@example.test');
    for (const id of ['#password', '#confirmPassword']) await page.locator(id).fill('Synthetic-feedback-42-Only!');
    await page.locator('#submit').click();
    await page.waitForURL(url => url.pathname === '/');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await page.goto('/?tab=tab-settings&settings=data-support&section=data-protection-section');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#retention-backup')).toBeVisible();
    await run(page, state);
    expect(errors).toEqual([]);
  } finally {
    try { await context?.close(); }
    finally { await fixture.stop(); }
  }
}

async function fillCard(page, sensor = false) {
  const card = page.locator(sensor ? '#retention-sensor' : '#retention-backup');
  await card.locator('[name=scope]').first().check();
  await card.locator('select').selectOption(sensor ? 'keep_days' : 'keep_last');
  await card.locator('[name=value]').fill(sensor ? '30' : '1');
  await card.locator('[type=submit]').click();
  await expect(card.locator('code')).toBeVisible();
}

module.exports = { withOwner, fillCard };
