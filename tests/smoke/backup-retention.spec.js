const { test, expect } = require('@playwright/test');
const { withOwner, fillCard } = require('./helpers/retention');
const { evaluateRetentionPreview } = require('../../lib/backup-retention-preview');

for (const checked of [true, false]) {
  for (const dismiss of checked ? ['Escape', 'Cancel'] : ['Escape', 'Cancel', 'Cancel then immediate Tab']) {
    test(`retention returns keyboard focus after ${dismiss}, acknowledged: ${checked}`, async ({ browser }) => {
      await withOwner(browser, async (page, state) => {
        await page.setViewportSize({ width: 320, height: 760 });
        await fillCard(page);
        await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
        const trigger = page.locator('#retention-backup .danger');
        await trigger.click();
        const review = page.locator('#system-dialog-message');
        await expect(review).toBeFocused();
        await page.keyboard.press('End');
        await page.keyboard.press('Tab');
        const gate = page.locator('#system-dialog-acknowledge-input');
        await expect(gate).toBeFocused();
        if (checked) await page.keyboard.press('Space');
        await expect(page.locator('#system-dialog-confirm')).toBeEnabled({ enabled: checked });
        await page.keyboard.press('Tab');
        await expect(page.locator('#system-dialog-cancel')).toBeFocused();
        if (checked && dismiss === 'Escape') await page.keyboard.press('Tab');
        await expect(page.locator(checked && dismiss === 'Escape' ? '#system-dialog-confirm' : '#system-dialog-cancel')).toBeFocused();
        await page.keyboard.press(dismiss === 'Escape' ? 'Escape' : 'Enter');
        // Observe before any locator action can scroll or refocus the trigger.
        const visible = () => trigger.evaluate(button => {
          const b = button.getBoundingClientRect();
          const style = getComputedStyle(button);
          const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
          const header = document.querySelector('.app-header');
          const top = getComputedStyle(header).position === 'sticky' ? header.getBoundingClientRect().bottom : 0;
          return document.activeElement === button && !button.disabled && button.matches(':focus-visible') &&
            style.outlineStyle === 'solid' && ring > 0 && b.top - ring >= top && b.bottom + ring <= innerHeight &&
            b.left - ring >= 0 && b.right + ring <= innerWidth &&
            [b.top + 1, b.top + b.height / 2, b.bottom - 1].every(y => button.contains(document.elementFromPoint(b.left + b.width / 2, y)));
        });
        const settle = () => trigger.evaluate(async button => {
          await Promise.all(button.getAnimations().filter(animation => animation instanceof CSSTransition)
            .map(animation => animation.finished));
        });
        const samples = { immediate: await visible() };
        expect(samples.immediate).toBe(true);
        const immediateTab = dismiss === 'Cancel then immediate Tab';
        if (!immediateTab) {
          await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
          samples.twoFrames = await visible();
          await settle();
          samples.settled = await visible();
        }
        expect(samples).toEqual(immediateTab ? { immediate: true } : { immediate: true, twoFrames: true, settled: true });
        await page.keyboard.press('Tab');
        const next = page.locator('#retention-backup > details > summary');
        expect(await next.evaluate(summary => document.activeElement === summary)).toBe(true);
        await settle();
        await expect(next).toBeFocused();
        expect(state.calls.map(call => call.endpoint)).toEqual(['preview']);
      });
    });
  }
}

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
