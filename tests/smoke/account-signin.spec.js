'use strict';

const { test, expect } = require('./smoke-server-fixture');
const { createAuthService } = require('../../lib/services/auth');
const { setupGhostEditsFixture } = require('./ghost-edits-fixture');

test('Settings offers a keyboard retry after foreground verification fails without a camera tile', async ({ page }) => {
  const authStatus = { enabled: true, authenticated: true, configured: true, user: { role: 'owner', id: 'owner-01' } };
  await setupGhostEditsFixture(page, { authStatus });
  await page.route(url => url.pathname === '/api/demo/status', route => route.fulfill({ json: { provisioned: false } }));
  await page.goto('/?tab=tab-settings&settings=data-support&section=account-management-section');
  const list = page.locator('#account-management-list');
  await expect(list).toBeVisible();
  await expect(list).toContainText('eligible-keeper');
  await page.route(url => url.pathname === '/api/auth/status', route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const retry = page.getByRole('button', { name: 'Recheck account', exact: true });
  await expect(retry).toBeVisible();
  await expect(list).toBeHidden();
  await expect(page.locator('#account-verification-status')).toContainText('verify your account');
  await retry.press('Enter');
  await expect(list).toBeVisible();
  await expect(list).toContainText('eligible-keeper');
  await expect(retry).toBeHidden();
});

for (const supported of [true, false]) {
  test(`setup recheck offers passkey sign-in only with browser support (${supported})`, async ({ page }) => {
    const service = createAuthService({ localAuthRuntime: { service: { configured: () => false } }, localAuthEnabled: () => true, env: {} });
    const headers = {};
    let body, reads = 0, writes = 0;
    service.renderLocalAuthPage({}, { setHeader(name, value) { headers[name] = value; }, type() { return this; }, send(html) { body = html; } });
    await page.route('**/login', route => route.fulfill({ body, headers, contentType: 'text/html; charset=utf-8' }));
    await page.route('**/api/auth/status', route => route.fulfill({ json: { authenticated: false, configured: ++reads > 1 } }));
    await page.route('**/api/auth/setup', route => {
      writes++;
      return route.fulfill({ status: 409, json: { code: 'AUTH_ALREADY_CONFIGURED' } });
    });
    await page.route('**/api/auth-v2/passkey/capability', route => route.fulfill({
      json: { secureContextEligible: true, signinEnabled: true }
    }));
    if (!supported) await page.addInitScript(() => Object.defineProperty(window, 'PublicKeyCredential', { value: undefined }));
    await page.goto('/login');
    await expect(page.locator('#submit')).toBeEnabled();
    const passkey = page.locator('#passkey-signin-btn');
    await expect(passkey).toBeHidden();
    for (const [name, value] of Object.entries({ setupToken: 'synthetic', username: 'example', email: 'sample@example.com',
      password: 'fixture only 123', confirmPassword: 'fixture only 123' })) await page.locator('#' + name).fill(value);
    await page.locator('#submit').click();
    await expect(page.locator('#auth-recheck')).toBeVisible();
    await page.locator('#auth-recheck').press('Enter');
    await expect(page.locator('#submit')).toHaveText('Sign in');
    await expect(passkey).toBeVisible({ visible: supported });
    expect({ reads, writes }).toEqual({ reads: 2, writes: 1 });
  });
}
