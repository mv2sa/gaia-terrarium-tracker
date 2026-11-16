'use strict';

const fs = require('fs');
const path = require('path');
const { expect, test, getSmokeNotesDir } = require('./smoke-server-fixture');
const { seedTrendsWorkspace, createSmokePage } = require('./trends-loading-helpers');

function resetExperimentalState() {
  const notes = getSmokeNotesDir();
  fs.rmSync(path.join(notes, 'auth', 'experimental-features.json'), { force: true });
}

function experimentalRequests(requests) {
  return requests.filter(request => {
    const pathname = new URL(request.url()).pathname;
    return pathname === '/api/backup/export/options'
      || pathname.startsWith('/api/backup/export/jobs')
      || pathname.startsWith('/api/backup/destinations')
      || pathname.startsWith('/api/backup/keys')
      || pathname.startsWith('/api/backup/restore')
      || pathname.startsWith('/api/keeper-ai');
  });
}

async function settleTextLayout(page) {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

async function narrowLayoutMetrics(page) {
  return page.evaluate(() => {
    const rect = selector => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return { left: box.left, right: box.right, width: box.width };
    };
    const overflowing = [...document.querySelectorAll('body *')]
      .filter(element => {
        const box = element.getBoundingClientRect();
        return box.right > innerWidth + .5 || box.left < -.5;
      })
      .slice(0, 12)
      .map(element => ({ id: element.id, className: element.className, tag: element.tagName,
        left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right }));
    return {
      innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      card: rect('#experimental-features-section'),
      control: rect('#experimental-features-section .experimental-features-control'),
      overflowing
    };
  });
}

async function prepareExperimentalPage(info, viewport) {
  seedTrendsWorkspace();
  resetExperimentalState();
  const { page, cleanup, consoleErrors } = await createSmokePage(test, info, {
    viewport, reducedMotion: 'reduce'
  });
  const requests = [];
  const serverErrors = [];
  page.on('request', request => requests.push(request));
  page.on('response', response => { if (response.status() >= 500) serverErrors.push(new URL(response.url()).pathname); });
  // Reveal and layout journeys do not exercise provider/backup protocols. Keep
  // those unrelated services deterministic and successful here; the separate
  // error test below owns the intentional 503 state.
  await page.route('**/api/keeper-ai/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ configured: false, enabled: false, validated: false, model: null, daily_limit: 20, usage: { calls: 0 } }) }));
  await page.route('**/api/backup/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) }));
  await page.route('**/api/sensors/scan*', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ channels: [] }) }));
  return { page, cleanup, consoleErrors, requests, serverErrors };
}

for (const [name, width, height] of [['desktop', 1280, 900], ['390', 390, 844], ['320', 320, 760]]) {
  test(`Experimental features stays closed, persists, and reveals only eligible surfaces at ${name}`, async ({}, info) => {
    const { page, cleanup, consoleErrors, requests, serverErrors } = await prepareExperimentalPage(info, { width, height });
    try {
      await page.goto('/?tab=tab-settings&settings=setup-hardware&section=experimental-features-section', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      const toggle = page.locator('#experimental-features-enabled');
      await expect(toggle).toBeEnabled();
      await expect(toggle).not.toBeChecked();
      await expect(page.locator('#experimental-features-status')).toContainText('Off');
      expect(experimentalRequests(requests)).toEqual([]);

      await page.locator('[data-tab="tab-reports"]').click();
      await expect(page.locator('#reports-form')).toBeVisible();
      await expect(page.locator('#keeper-review')).toBeHidden();
      await expect(page.locator('#reports-form')).toBeVisible();

      await page.locator('[data-tab="tab-settings"]').click();
      await page.locator('#settings-subpage-chip-setup-hardware').click();
      await toggle.click();
      await expect(toggle).toBeChecked();
      await expect(page.locator('#experimental-features-status')).toContainText('only reveals');
      await page.screenshot({ path: info.outputPath(`experimental-${name}-toggle-on.png`), animations: 'disabled', fullPage: true });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      await expect(page.locator('#experimental-features-enabled')).toBeChecked();

      await page.goto('/?tab=tab-settings&settings=data-support&section=data-protection-section', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#data-protection-section')).toBeVisible();
      await expect.poll(() => page.locator('#data-protection-section .experimental-badge').count()).toBeGreaterThan(0);
      await expect(page.locator('#keeper-ai-settings-section')).toBeVisible();
      await expect.poll(() => page.locator('#keeper-ai-settings-section .experimental-badge').count()).toBeGreaterThan(0);
      await page.goto('/?tab=tab-reports', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#keeper-review')).toBeVisible();
      await expect.poll(() => page.locator('#keeper-review .experimental-badge').count()).toBeGreaterThan(0);
      await expect(page.locator('#reports-form')).toBeVisible();
      if (width === 390) await page.screenshot({ path: info.outputPath('experimental-390-reports-on.png'), animations: 'disabled', fullPage: true });

      await page.goto('/?tab=tab-settings&settings=setup-hardware&section=experimental-features-section', { waitUntil: 'domcontentloaded' });
      await page.locator('#experimental-features-enabled').click();
      await expect(page.locator('#experimental-features-enabled')).not.toBeChecked();
      await page.screenshot({ path: info.outputPath(`experimental-${name}-toggle-off.png`), animations: 'disabled', fullPage: true });
      const recoveryId = 'synthetic-recovery-job';
      const recoveryHash = 'a'.repeat(64);
      await page.route(`**/api/backup/restore/jobs/${recoveryId}`, route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: recoveryId, sha256: recoveryHash, status: 'applied', mode: 'overwrite', completion_pending: true })
      }));
      await page.evaluate(({ id, sha256 }) => localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id, sha256, mode: 'overwrite', completion_pending: true })), { id: recoveryId, sha256: recoveryHash });
      await page.goto('/?tab=tab-settings&settings=data-support&section=data-protection-section', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#data-protection-section')).toBeVisible();
      await expect(page.locator('#btn-restore-apply')).toHaveText('Finish restore');
      await expect(page.locator('#backup-selective')).toBeVisible();
      await expect(page.locator('#backup-selection-fields')).toBeHidden();
      await expect.poll(() => page.locator('#data-protection-section [data-experimental-recovery-notice]').count()).toBe(1);
      await page.screenshot({ path: info.outputPath(`experimental-${name}-recovery-only.png`), animations: 'disabled', fullPage: true });
      await page.evaluate(() => localStorage.removeItem('terrarium_selective_restore_job_v2'));
      await page.goto('/?tab=tab-settings&settings=data-support&section=historical-archive-section', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#historical-archive-section')).toBeVisible();
      await expect(page.locator('#data-protection-section')).toBeHidden();
      await expect(page.locator('#keeper-ai-settings-section')).toBeHidden();
      await page.goto('/?tab=tab-reports', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#reports-form')).toBeVisible();
      await expect(page.locator('#keeper-review')).toBeHidden();

      await page.screenshot({ path: info.outputPath(`experimental-features-${name}-off.png`), animations: 'disabled', fullPage: true });
      expect(serverErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await cleanup();
    }
  });
}

test('Experimental features fits 390px at 200% text and keeps its enabled badge compact', async ({}, info) => {
  const { page, cleanup, consoleErrors, serverErrors } = await prepareExperimentalPage(info, { width: 390, height: 844 });
  try {
    await page.goto('/?tab=tab-settings&settings=setup-hardware&section=experimental-features-section', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    const toggle = page.locator('#experimental-features-enabled');
    await expect(toggle).toBeEnabled();
    await toggle.click();
    await expect(page.locator('#experimental-features-status')).toContainText('only reveals');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(toggle).toBeChecked();

    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await settleTextLayout(page);
    const onLayout = await narrowLayoutMetrics(page);
    expect(onLayout.scrollWidth, JSON.stringify(onLayout)).toBeLessThanOrEqual(onLayout.innerWidth);
    expect(onLayout.card.right, JSON.stringify(onLayout)).toBeLessThanOrEqual(onLayout.innerWidth + .5);
    expect(onLayout.control.right, JSON.stringify(onLayout)).toBeLessThanOrEqual(onLayout.innerWidth + .5);
    await page.screenshot({ path: info.outputPath('experimental-390-200pct-on.png'), animations: 'disabled', fullPage: true });
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });

    await page.goto('/?tab=tab-settings&settings=data-support&section=data-protection-section', { waitUntil: 'domcontentloaded' });
    const badge = page.locator('#data-protection-section .experimental-badge').first();
    await expect(badge).toBeVisible();
    const badgeHeight = await badge.evaluate(element => element.getBoundingClientRect().height);
    expect(badgeHeight).toBeLessThan(32);
    await page.screenshot({ path: info.outputPath('experimental-390-data-support-on.png'), animations: 'disabled', fullPage: true });

    await page.goto('/?tab=tab-settings&settings=setup-hardware&section=experimental-features-section', { waitUntil: 'domcontentloaded' });
    await expect(toggle).toBeEnabled();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(page.locator('#experimental-features-status')).toContainText('Off');
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await settleTextLayout(page);
    const offLayout = await narrowLayoutMetrics(page);
    expect(offLayout.scrollWidth, JSON.stringify(offLayout)).toBeLessThanOrEqual(offLayout.innerWidth);
    expect(offLayout.card.right, JSON.stringify(offLayout)).toBeLessThanOrEqual(offLayout.innerWidth + .5);
    expect(offLayout.control.right, JSON.stringify(offLayout)).toBeLessThanOrEqual(offLayout.innerWidth + .5);
    await page.screenshot({ path: info.outputPath('experimental-390-200pct-off.png'), animations: 'disabled', fullPage: true });
    expect(serverErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await cleanup();
  }
});

test('Experimental setting failures stay closed and offer a retry', async ({}, info) => {
  seedTrendsWorkspace();
  resetExperimentalState();
  const { page, cleanup } = await createSmokePage(test, info, { viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  try {
    await page.route('**/api/experimental-features', route => route.fulfill({ status: 503, json: { error: 'synthetic unavailable' } }));
    await page.goto('/?tab=tab-settings&settings=setup-hardware&section=experimental-features-section', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#experimental-features-retry')).toBeVisible();
    await expect(page.locator('#data-protection-section')).toBeHidden();
    await expect(page.locator('#keeper-ai-settings-section')).toBeHidden();
  } finally {
    await cleanup();
  }
});
