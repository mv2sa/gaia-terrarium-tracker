const { expect, test } = require('./smoke-server-fixture');
const { seedTrendsWorkspace, createSmokePage } = require('./trends-loading-helpers');

test('Owner historical archive is scoped, paged and never renders original analysis', async ({}, info) => {
  seedTrendsWorkspace();
  const { page, cleanup, consoleErrors } = await createSmokePage(test, info, { viewport: { width: 390, height: 844 } });
  const requests = [];
  await page.route('**/api/sensors/scan*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ channels: [] }) }));
  await page.route('**/api/archive?*', route => {
    const url = new URL(route.request().url()); requests.push(url);
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ items: [{ id: url.searchParams.has('cursor') ? 'two' : 'one', filename: url.searchParams.has('cursor') ? 'second.jsonl' : 'original.jsonl', kind: 'observations', size_bytes: 120, content: 'Never render original AI content' }], next_cursor: url.searchParams.has('cursor') ? null : 'opaque+/=&' }) });
  });
  try {
    await page.goto('/?tab=tab-settings&settings=data-support&section=historical-archive-section', { waitUntil: 'domcontentloaded' });
    const archive = page.locator('#historical-archive-section');
    await expect(archive).toBeVisible();
    await expect(archive).toContainText('may contain private records');
    await expect(archive).toContainText('not a backup package');
    await expect(archive).toContainText('original.jsonl');
    await expect(archive).not.toContainText('Never render original AI content');
    const link = archive.getByRole('link', { name: 'Download original.jsonl', exact: true });
    await expect(link).toHaveAttribute('href', '/api/archive/download?terrarium=smoke-enclosure&id=one');
    await page.locator('#archive-next').click();
    await expect(archive).toContainText('second.jsonl');
    await expect(page.locator('#archive-next')).toBeDisabled();
    await expect(page.locator('#historical-archive-status')).toBeFocused();
    await page.locator('#archive-previous').click();
    await expect(archive).toContainText('original.jsonl');
    expect(requests.every(url => url.searchParams.get('terrarium') === 'smoke-enclosure' && url.searchParams.get('limit') === '25')).toBe(true);
    expect(requests.some(url => url.searchParams.get('cursor') === 'opaque+/=&')).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(consoleErrors).toEqual([]);
  } finally { await cleanup(); }
});
