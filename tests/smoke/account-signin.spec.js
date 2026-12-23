'use strict';

const { test, expect } = require('./smoke-server-fixture');
const { createAuthService } = require('../../lib/services/auth');
const { setupGhostEditsFixture } = require('./ghost-edits-fixture');

test('Settings can establish its first verified Owner after the initial status read fails', async ({ page }) => {
  const authStatus = { enabled: true, authenticated: true, configured: true, user: { role: 'owner', id: 'owner-01' } };
  await setupGhostEditsFixture(page, { authStatus });
  await page.route(url => url.pathname === '/api/demo/status', route => route.fulfill({ json: { provisioned: false } }));
  await page.route(url => url.pathname === '/api/auth/status', route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  const writes = [];
  page.on('request', req => { if (req.url().includes('/api/auth/accounts') && req.method() !== 'GET') writes.push(req.method()); });
  await page.goto('/?tab=tab-settings&settings=data-support&section=account-management-section');
  const retry = page.locator('#btn-account-verification-retry');
  await expect(retry).toBeVisible();
  await expect(page.locator('#account-management-list')).toBeHidden();
  await retry.press('Enter');
  await expect(page.locator('#account-management-list')).toContainText('eligible-keeper');
  await expect(retry).toBeHidden();
  const disable = page.locator('.account-management-toggle').first();
  await disable.focus();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('#account-management-section .settings-section-toggle')).toBeFocused();
  await expect(disable).toBeVisible();
  await disable.press('Enter');
  await expect(page.locator('#system-dialog-modal')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await expect(page.locator('#account-management-section .settings-section-toggle')).toBeFocused();
  expect(writes).toEqual([]);
});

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
  const held = Promise.withResolvers();
  let requests = 0;
  await page.route(url => url.pathname === '/api/auth/status', async route => {
    requests++;
    await held.promise;
    await route.fulfill({ status: 503, json: {} });
  }, { times: 1 });
  await retry.focus();
  try {
    await page.keyboard.press('Enter');
    await expect(page.locator('#account-verification-status')).toContainText('Checking');
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Enter');
    await expect(list).toBeHidden();
  } finally { held.resolve(); }
  await expect(page.locator('#account-verification-status')).toContainText('verify your account');
  await expect(retry).toBeFocused();
  await expect(retry).toBeEnabled();
  expect(requests).toBe(1);
  await retry.press('Enter');
  await expect(list).toBeVisible();
  await expect(list).toContainText('eligible-keeper');
  await expect(retry).toBeHidden();
  await expect(page.locator('#account-management-section .settings-section-toggle')).toBeFocused();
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

test('passkey eligibility recovers when the page module loads during a pending password request', async ({ page }) => {
  const auth = createAuthService({ localAuthRuntime: { service: { configured: () => true } }, localAuthEnabled: () => true, env: {} });
  const headers = {};
  let body, attempts = 0;
  const moduleLoad = Promise.withResolvers(), reply = Promise.withResolvers();
  auth.renderLocalAuthPage({}, { setHeader(key, value) { headers[key] = value; }, type() { return this; }, send(html) { body = html; } });
  await page.route(url => url.pathname === '/login', route => route.fulfill({ body, headers, contentType: 'text/html; charset=utf-8' }));
  await page.route('**/api/auth/status', route => route.fulfill({ json: { configured: true, authenticated: false } }));
  await page.route('**/vendor/simplewebauthn-browser/index.js', async route => {
    await moduleLoad.promise;
    await route.fulfill({ contentType: 'text/javascript', body: 'export function startAuthentication() { throw Error("unused"); }' });
  });
  await page.route('**/api/auth-v2/passkey/capability', route => route.fulfill({
    json: { secureContextEligible: true, signinEnabled: true }
  }));
  await page.route('**/api/auth/login', async route => {
    attempts++;
    await reply.promise;
    await route.fulfill({ status: 401, json: { error: 'Sign-in not confirmed.' } });
  });
  try {
    await page.goto('/login', { waitUntil: 'commit' });
    await page.locator('#email').fill('sample@example.com');
    await page.locator('#password').fill('synthetic sample');
    await page.locator('#submit').click();
    await expect(page.locator('#submit')).toBeDisabled();
    moduleLoad.resolve();
    await page.waitForLoadState('domcontentloaded');
    await expect(page.locator('#passkey-signin-btn')).toBeHidden();
  } finally { moduleLoad.resolve(); reply.resolve(); }
  await expect(page.locator('#submit')).toBeEnabled();
  await expect(page.locator('#passkey-signin-btn')).toBeVisible();
  expect(attempts).toBe(1);
});
