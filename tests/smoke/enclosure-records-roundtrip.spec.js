'use strict';

const fs = require('node:fs');
const { expect, test } = require('./smoke-server-fixture');
const { createSmokePage, seedTrendsWorkspace } = require('./trends-loading-helpers');
const { listZipEntries } = require('../../lib/archive-helper');

const backupSettings = '/?tab=tab-settings&settings=data-support&section=data-protection-section';

async function setBackupFeature(page, baseURL, enabled) {
  const response = await page.request.put(`${baseURL}/api/experimental-features`, {
    data: { feature: 'blue_whale', enabled }
  });
  expect(response.ok()).toBe(true);
}

async function openBackup(page, baseURL) {
  await setBackupFeature(page, baseURL, true);
  await page.goto(baseURL + backupSettings);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
}

test('an altered ZIP with the original response headers never reaches the download link', async ({ smokeServer }, info) => {
  seedTrendsWorkspace();
  const { page, cleanup } = await createSmokePage(test, info, { reducedMotion: 'reduce' });
  const { features } = await (await page.request.get('/api/experimental-features')).json();
  const downloads = [];
  page.on('download', file => downloads.push(file));
  try {
    await openBackup(page, smokeServer.baseURL);
    for (const kind of ['same length', 'truncated']) {
      const url = /\/api\/backup\/export\/jobs\/[^/]+\/download(?:\?|$)/;
      const changeBody = async route => {
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        expect(response.headers()['x-backup-sha256']).toMatch(/^[a-f0-9]{64}$/);
        const original = await response.body();
        const altered = Buffer.from(original);
        altered[0] ^= 1;
        await route.fulfill({ response, body: kind === 'truncated' ? original.subarray(0, -1) : altered });
      };
      await page.route(url, changeBody);
      await page.locator('#btn-download-backup').click();
      await expect(page.locator('#backup-export-progress')).toContainText('could not be verified');
      await expect(page.locator('#btn-download-backup')).toBeEnabled();
      await page.unroute(url, changeBody);
      expect(downloads).toHaveLength(0);
    }
    const [file] = await Promise.all([page.waitForEvent('download'), page.locator('#btn-download-backup').click()]);
    expect(await listZipEntries(fs.readFileSync(await file.path()))).toContainEqual(expect.objectContaining({ name: 'backup-manifest.json' }));
    expect(downloads).toHaveLength(1);
  } finally {
    try { if (!features.blue_whale) await setBackupFeature(page, smokeServer.baseURL, false); }
    finally { await cleanup(); }
  }
});
