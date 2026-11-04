const { expect, test } = require('./smoke-server-fixture');

const animal = { id: 'first-run-arbitrary-animal', name: 'Example woodland', role: 'animal', theme: 'treebark' };

async function routeInstall(page, { established = false } = {}) {
  const requests = [];
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    requests.push({ path: url.pathname, method: route.request().method() });
    const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (url.pathname === '/api/auth/status') return json({ enabled: false, authenticated: false, role: null });
    if (url.pathname === '/api/demo/status') return json({ provisioned: false });
    if (url.pathname === '/api/terrariums' && route.request().method() === 'GET') {
      return json(established
        ? { scope: 'real', default_terrarium: animal.id, terrariums: [animal], needs_setup: false }
        : { scope: 'real', default_terrarium: null, terrariums: [], needs_setup: true });
    }
    if (url.pathname === '/api/terrariums' && route.request().method() === 'POST') {
      return json({ created: animal.id, default_terrarium: animal.id, terrariums: [animal] }, 201);
    }
    if (url.pathname === '/api/onboarding-checklist') return json({ error: 'source unavailable' }, 503);
    if (url.pathname === '/api/setup-checks') return json({ overall_status: 'warning', global_checks: [
      { id: 'storage', label: 'Record storage', summary: 'Storage requires review.', status: 'warning' }
    ], terrariums: [{ terrarium_id: animal.id, name: animal.name, status: 'warning', capability_checks: [
      { id: 'camera', label: 'Camera source', summary: 'The current source requires review.', status: 'warning' }
    ] }] });
    if (url.pathname === '/api/config') return json({ temperatureUnit: 'c' });
    if (url.pathname === '/api/overview') return json({ scope: 'installation', checked_at: '2026-07-10T12:00:00Z', timezone: 'UTC', items: [{
      terrarium: animal,
      sensors: { status: 'unavailable', source: 'sensor source requires review', probes: [] },
      targets: { status: 'unavailable', values: null },
      camera: { status: 'unavailable', freshness: 'unknown', media: null }
    }], next_cursor: null });
    if (url.pathname === '/api/timeline') return json({ items: [], next_cursor: null, sources: {} });
    return json({});
  });
  return requests;
}

test('established animal registry retires the Overview card without probing a failed checklist source', async ({ page }) => {
  const requests = await routeInstall(page, { established: true });
  await page.goto('/?date=2026-07-10');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
  await expect(page.locator('#overview-grid .overview-camera')).toContainText('Camera');
  await expect(page.locator('#overview-grid .overview-camera')).toContainText('Unavailable');

  await page.locator('[data-tab="tab-settings"]').click();
  await expect(page.locator('#setup-validation-body')).toContainText('Record storage');
  await expect(page.locator('#setup-validation-body')).toContainText('Needs review');
  await expect(page.locator('#setup-validation-body')).toContainText('Camera source');
  await expect(page.locator('#btn-view-setup-checklist')).toBeHidden();
  expect(requests.some(request => request.path === '/api/onboarding-checklist')).toBe(false);
});

test('mandatory empty-install wizard remains available and retires the checklist shortcut after creation', async ({ page }) => {
  const requests = await routeInstall(page);
  await page.goto('/');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#onboarding-overlay')).toBeVisible();
  await expect(page.locator('#onboarding-title')).toContainText('Set Up Your First Terrarium');

  await page.locator('#ob-name').fill('Example woodland');
  await page.locator('#onboarding-next').click();
  await page.locator('#ob-species').fill('Gecko');
  await page.locator('#onboarding-next').click();
  await page.locator('#onboarding-create').click();

  await expect(page.locator('#onboarding-overlay')).toBeHidden();
  await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
  await expect(page.locator('#btn-view-setup-checklist')).toBeHidden();
  expect(requests.filter(request => request.path === '/api/onboarding-checklist')).toHaveLength(0);
});
