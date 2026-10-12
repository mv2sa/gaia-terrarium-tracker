const { chromium, expect, test } = require('@playwright/test');
const { OWNER_PASSWORD } = require('./seed-owner-keeper');

// Evergreen EV-03A keeper journey: an Owner promotes an active enabled Keeper to Owner through
// the full three-step Settings -> Data & Support -> Account Management dialog (continuity labels
// -> password re-auth -> review & confirm), proving the frozen backend contract end to end in a
// real browser. Runs on its own isolated Local-Auth-enabled server (playwright.evergreen-owner
// .config.js) with a pre-seeded Owner + Keeper account (tests/evergreen-browser-owner/
// seed-owner-keeper.js) so it never depends on the invitation/email flow just to get a second
// account to promote. Passkey re-auth is covered deterministically at the unit/integration level
// (tests/frontend/account-promotion-domain.vitest.js,
// tests/frontend/public-app-settings-account-promotion.vitest.js) since no WebAuthn authenticator
// is available in this headless environment.

async function stubExternalAssets(context) {
  await context.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await context.route('**/api/sensors/map', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ probes: [] }) }));
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await context.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
}

async function openDataSupportSettings(page) {
  await page.locator('.tab-btn[data-tab="tab-settings"]').click();
  await page.locator('#settings-subpage-chip-data-support').click();
  const toggle = page.locator('#account-management-section .settings-section-toggle');
  if (await toggle.count()) await toggle.click();
  await expect(page.locator('#account-management-list')).toBeVisible();
}

test.describe.configure({ mode: 'serial' });
let browser;
let context;
let page;
let terrariumId;

test.beforeAll(async () => {
  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await stubExternalAssets(context);
  page = await context.newPage();

  // Establish the Owner's session via the real login API (sets the tt_session cookie in this
  // browser context) before ever navigating to the app shell, so the very first page load is
  // already authenticated and never has to pass through the client-rendered /login form.
  const login = await page.request.post('/api/auth/login', {
    data: { email: 'owner', password: OWNER_PASSWORD }
  });
  expect(login.ok()).toBeTruthy();

  const created = await page.request.post('/api/terrariums', {
    data: { name: 'Owner Promotion Journey', theme: 'tropical', hasCamera: false, hasSensors: false, occupancy: 'residentless' }
  });
  expect(created.ok()).toBeTruthy();
  ({ created: terrariumId } = await created.json());
});

test.afterAll(async () => {
  await context.close();
  await browser.close();
});

test('an Owner promotes an active enabled Keeper to Owner through the full labels -> password re-auth -> review flow', async () => {
  const browserErrors = [];
  page.on('console', message => {
    if (message.type() !== 'error') return;
    // The one deliberately-triggered console entry: Chrome logs the deliberately-wrong-password
    // re-auth attempt's 401 as a failed-resource console error even though the app itself handles
    // it gracefully (inline message, no thrown exception) -- proving that path is exercised for
    // real rather than a silent success-only happy path.
    if (message.text().includes('401')) return;
    browserErrors.push(`console: ${message.text()}`);
  });
  page.on('pageerror', error => browserErrors.push(`page: ${error.message}`));

  await page.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await openDataSupportSettings(page);

  const keeperRow = page.locator('.account-management-row[data-account-id="keeper-1"]');
  await expect(keeperRow).toBeVisible();
  await expect(keeperRow).toContainText('Keeper');
  const promoteBtn = keeperRow.locator('.account-management-promote');
  await expect(promoteBtn).toBeVisible();

  await promoteBtn.click();
  const modal = page.locator('#account-promotion-modal');
  await expect(modal).toBeVisible();
  await expect(page.locator('#account-promotion-target-identity')).toContainText('keeperkim');
  await expect(page.locator('#account-promotion-target-identity')).toContainText('Keeper');
  await expect(page.locator('#account-promotion-target-identity')).toContainText('Owner');

  // Step 1: continuity labels. Submitting empty first proves the Redline validation contract
  // marks both required fields without silently advancing.
  await page.locator('#btn-account-promotion-continue').click();
  await expect(page.locator('#account-promotion-actor-label')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#account-promotion-step-reauth')).toBeHidden();

  await page.locator('#account-promotion-actor-label').fill('Household Owner');
  await page.locator('#account-promotion-subject-label').fill('Kim the Keeper');
  await page.locator('#btn-account-promotion-continue').click();

  // Step 2: password re-auth. A wrong password shows a generic message and stays on this step.
  const step2 = page.locator('#account-promotion-step-reauth');
  await expect(step2).toBeVisible();
  await expect(page.locator('#account-promotion-reauth-target')).toHaveText('keeperkim');
  await page.locator('#account-promotion-password').fill('definitely-the-wrong-password');
  await page.locator('#btn-account-promotion-password').click();
  await expect(page.locator('#account-promotion-reauth-message')).toBeVisible();
  await expect(page.locator('#account-promotion-step-review')).toBeHidden();
  // Password input is never retained after a request, success or failure.
  await expect(page.locator('#account-promotion-password')).toHaveValue('');

  await page.locator('#account-promotion-password').fill(OWNER_PASSWORD);
  await page.locator('#btn-account-promotion-password').click();

  // Step 3: review & confirm. Exact target identity, both labels, and the role-change/credential
  // preservation copy, with Confirm promotion as the one primary action.
  const step3 = page.locator('#account-promotion-step-review');
  await expect(step3).toBeVisible();
  await expect(page.locator('#account-promotion-review-identity')).toHaveText('keeperkim');
  await expect(page.locator('#account-promotion-review-actor-label')).toHaveText('Household Owner');
  await expect(page.locator('#account-promotion-review-subject-label')).toHaveText('Kim the Keeper');
  await expect(step3).toContainText('preserved');
  const confirmBtn = page.locator('#btn-account-promotion-confirm');
  await expect(confirmBtn).toHaveClass(/\bprimary\b/);

  await confirmBtn.click();
  await expect(page.locator('.toast').filter({ hasText: 'keeperkim is now an Owner.' })).toBeVisible();
  await expect(modal).toBeHidden();

  // The roster reflects the promotion: role badge flips to Owner, the continuity label the Owner
  // just entered for the new Owner appears, and the Promote control is gone (an Owner is never
  // promotable again).
  await expect(keeperRow.locator('.setup-check-badge').first()).toHaveText('Owner');
  await expect(keeperRow.locator('.account-management-continuity')).toHaveText('Kim the Keeper');
  await expect(keeperRow.locator('.account-management-promote')).toHaveCount(0);

  expect(browserErrors).toEqual([]);
});
