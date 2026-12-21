const { test, expect } = require('@playwright/test');
const { withOwner, fillCard } = require('./helpers/retention');
const { evaluateRetentionPreview } = require('../../lib/backup-retention-preview');

test('mixed enclosure coverage and rules survive review; focus requires a fresh preview', async ({ browser }) => {
  await withOwner(browser, async (page, state) => {
    const category = 'application_archives';
    const points = [['mixed', 'east', 'west'], ['pin', 'west'], ['latest', 'west']].map(([point_id, ...terrarium_ids], i) => {
      const timestamp_ms = Date.UTC(2026, 1, i + 1);
      return { point_id, terrarium_ids, reference_ids: i === 0 ? ['upstairs'] : [], timestamp_ms, timestamp_iso: new Date(timestamp_ms).toISOString(),
        measured_bytes: 1024, category, source_kind: 'manual_delivery' };
    });
    await page.route('**/api/backup/retention/preview', route => route.fulfill({ json: evaluateRetentionPreview({
      request: route.request().postDataJSON(), scopes: [{ category, scope_id: 'dest:local', status: 'ok',
        restore_anchors_inspected: true, points }]
    }) }));
    const card = page.locator('#retention-backup');
    await card.locator('form summary').click();
    const pins = card.locator('textarea');
    await pins.fill('pin');
    await fillCard(page);
    const refresh = page.waitForResponse('**/api/experimental-features');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await refresh;
    await expect(card.locator('.danger')).toBeDisabled();
    await expect(pins).toHaveValue('pin');
    await expect(card.locator('select')).toHaveValue('keep_last');
    await expect(card.locator('[name=value]')).toHaveValue('1');
    await expect(card.locator('[name=scope]').first()).toBeChecked();
    await card.locator('[type=submit]').click();
    await expect(card.locator('.retention-warning')).toContainText('east');
    await expect(card.locator('.retention-warning')).toContainText('Room Reference without known remaining coverage here: upstairs');
    await card.locator('.danger').click();
    await expect(page.getByRole('dialog')).toContainText('east');
    await expect(page.getByRole('dialog')).toContainText('Room Reference without known remaining coverage here: upstairs');
    await page.keyboard.press('Escape');
    await pins.fill('pin\nmixed');
    await card.locator('[type=submit]').click();
    await expect(card).toContainText('0 candidates');
    await expect(card.locator('.retention-warning')).toHaveCount(0);
    expect(state.calls).toEqual([]);
  });
});

test('stale and partial responses require another preview; revocation removes evidence', async ({ browser }) => {
  await withOwner(browser, async (page, state) => {
    const card = page.locator('#retention-backup');
    const confirm = async () => {
      await card.locator('.danger').click();
      await page.locator('#system-dialog-acknowledge-input').check();
      await page.locator('#system-dialog-confirm').click();
    };
    await fillCard(page);
    state.failure = { status: 409, json: { code: 'BACKUP_RETENTION_PREVIEW_STALE', error: '/private' } };
    await confirm();
    await expect(card).toContainText('out of date');
    await expect(card.locator('.danger')).toBeDisabled();
    await expect(card).not.toContainText('/private');
    state.failure = null;
    state.partial = true;
    await fillCard(page);
    await confirm();
    await expect(card).toContainText('1 deleted');
    await expect(card.locator('.danger')).toBeDisabled();
    const audit = card.locator('.retention-audit');
    const details = await audit.textContent();
    expect(details).toContain('receipt removed');
    const refreshed = page.waitForResponse('**/api/experimental-features');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await refreshed;
    await expect(audit).toBeVisible();
    await expect(audit).toHaveText(details);
    await expect(card.locator('.danger')).toBeDisabled();
    state.failure = { status: 403, json: { code: 'BACKUP_RETENTION_AUTHORITY_REQUIRED' } };
    await card.locator('[name=scope]').first().check();
    await card.locator('select').selectOption('keep_last');
    await card.locator('[name=value]').fill('1');
    await card.locator('[type=submit]').click();
    await expect(page.locator('#backup-retention')).toContainText('Owner access');
    await expect(card).toHaveCount(0);
  });
});

test('a lost Apply response keeps reconciliation guidance across focus and another preview', async ({ browser }) => {
  await withOwner(browser, async page => {
    const card = page.locator('#retention-backup');
    const audit = card.locator('.retention-audit');
    await page.route('**/api/backup/retention/apply', route => route.abort());
    await fillCard(page);
    await card.locator('.danger').click();
    await page.locator('#system-dialog-acknowledge-input').check();
    await page.locator('#system-dialog-confirm').click();
    await expect(audit).toContainText('Outcome unknown');
    const refreshed = page.waitForResponse('**/api/experimental-features');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await refreshed;
    await expect(audit).toBeVisible();
    await expect(audit).toContainText('reconcile interrupted work');
    await expect(card.locator('.danger')).toBeDisabled();
    await fillCard(page);
    await expect(audit).toContainText('Outcome unknown');
  });
});

test('Owner previews, cancels, confirms only the reviewed points and reconciles explicitly', async ({ browser }) => {
  await withOwner(browser, async (page, state) => {
    const apply = page.getByRole('button', { name: 'Apply retention…' });
    await expect(apply).toBeDisabled();
    expect(state.calls).toEqual([]);
    await fillCard(page);
    await apply.click();
    await page.keyboard.press('Escape');
    expect(state.calls).toHaveLength(1);
    await page.locator('#retention-backup-value').fill('2');
    await expect(apply).toBeDisabled();
    await fillCard(page);
    const hash = await page.locator('#retention-backup code').textContent();
    await apply.click();
    await expect(page.getByRole('dialog')).toContainText(hash);
    await page.locator('#system-dialog-acknowledge-input').check();
    await page.locator('#system-dialog-confirm').click();
    await expect(page.locator('.retention-audit')).toContainText('2 deleted');
    expect(state.calls.at(-1)).toEqual({ endpoint: 'apply', body: { ...state.calls[1].body, confirm_preview_digest: hash } });
    await page.getByText('Reconcile an interrupted operation').click();
    await page.locator('[name=allInterrupted]').check();
    await page.getByText('Review reconciliation…').click();
    await page.locator('#system-dialog-confirm').click();
    await expect(page.locator('.retention-audit')).toContainText('0 interrupted');
    await fillCard(page, true);
    await expect(page.locator('#retention-sensor .danger')).toHaveCount(0);
    expect(state.calls.map(c => c.endpoint)).toEqual(['preview', 'preview', 'apply', 'reconcile', 'sensor-preview']);
  });
});
