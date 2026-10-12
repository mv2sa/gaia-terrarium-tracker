const { chromium, expect, test } = require('@playwright/test');
const { OWNER_PASSWORD, OWNER_3_ID, OWNER_4_ID, OWNER_5_ID, OWNER_6_ID } = require('./seed-owner-keeper');

// Evergreen EV-03B Owner-authority journey: Demote to Keeper, Remove access, Restore access, and
// self-demote/self-remove-access cookie redirect, all through the full Settings -> Data & Support
// -> Account Management dialogs, proving the frozen backend contract end to end in a real browser.
// Shares the isolated Local-Auth-enabled server/fixture with owner-promotion.spec.js
// (playwright.evergreen-owner.config.js, tests/evergreen-browser-owner/seed-owner-keeper.js) --
// see that fixture's own comment for why every account here is disjoint from the ones the
// promotion journey touches, and why this file logs in as owner-2 ('secondowner') rather than
// owner-1 ('owner'), so file execution order never matters and no single actor's real re-auth
// attempts approach the server's own per-actor rate limit across the shared server process.
// Passkey re-auth is covered deterministically at the unit/feature level
// (tests/frontend/owner-accounts-domain.vitest.js,
// tests/frontend/public-app-settings-account-owner-actions.vitest.js,
// tests/frontend/public-app-settings-account-reenable.vitest.js) since no WebAuthn authenticator
// is available in this headless environment -- mirroring owner-promotion.spec.js's own precedent.
//
// A genuine 202-pending/retry outcome cannot be organically reproduced against the real,
// unmodified, independently-approved backend: `credentialCleanup` only fails (producing 202) on a
// real Better Auth error, and this fixture has no such failure to trigger. That specific
// interaction is instead proven here with Playwright's own `page.route()` response interception --
// still real DOM/JS code running in a real browser, only the server response is stood in for --
// exactly like `stubExternalAssets()` below already does for fonts/sensor map. It is fully covered
// without interception too at the feature-module level referenced above.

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

  const login = await page.request.post('/api/auth/login', { data: { email: 'secondowner', password: OWNER_PASSWORD } });
  expect(login.ok()).toBeTruthy();

  const created = await page.request.post('/api/terrariums', {
    data: { name: 'Owner Authority Journey', theme: 'tropical', hasCamera: false, hasSensors: false, occupancy: 'residentless' }
  });
  expect(created.ok()).toBeTruthy();
  ({ created: terrariumId } = await created.json());
});

test.afterAll(async () => {
  await context.close();
  await browser.close();
});

test('an Owner demotes another active Owner to Keeper through the full labels -> re-auth -> review flow', async () => {
  const browserErrors = [];
  page.on('console', message => { if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`); });
  page.on('pageerror', error => browserErrors.push(`page: ${error.message}`));

  await page.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await openDataSupportSettings(page);

  const row = page.locator(`.account-management-row[data-account-id="${OWNER_3_ID}"]`);
  await expect(row).toBeVisible();
  await expect(row.locator('.setup-check-badge').first()).toHaveText('Owner');
  const demoteBtn = row.locator('.account-management-demote');
  await expect(demoteBtn).toBeVisible();
  await expect(row.locator('.account-management-remove')).toBeVisible();

  await demoteBtn.click();
  const modal = page.locator('#account-owner-action-modal');
  await expect(modal).toBeVisible();
  await expect(page.locator('#account-owner-action-title')).toHaveText('Demote to Keeper');
  await expect(page.locator('#account-owner-action-target-identity')).toContainText('thirdowner');

  await page.locator('#account-owner-action-actor-label').fill('Household Owner');
  await page.locator('#account-owner-action-subject-label').fill('Third Owner');
  await page.locator('#btn-account-owner-action-continue').click();

  const step2 = page.locator('#account-owner-action-step-reauth');
  await expect(step2).toBeVisible();
  await page.locator('#account-owner-action-password').fill(OWNER_PASSWORD);
  await page.locator('#btn-account-owner-action-password').click();

  const step3 = page.locator('#account-owner-action-step-review');
  await expect(step3).toBeVisible();
  await expect(page.locator('#account-owner-action-review-role-change')).toHaveText('Owner \u2192 Keeper');
  const confirmBtn = page.locator('#btn-account-owner-action-confirm');
  await expect(confirmBtn).toHaveText('Confirm demotion');
  // No self-acknowledgement gate for acting on someone else's account.
  await expect(page.locator('#account-owner-action-self-ack-row')).toBeHidden();

  await confirmBtn.click();
  await expect(page.locator('.toast')).toBeVisible();
  await expect(modal).toBeHidden();

  await expect(row.locator('.setup-check-badge').first()).toHaveText('Keeper', { timeout: 15_000 });
  await expect(row.locator('.account-management-demote')).toHaveCount(0);

  expect(browserErrors).toEqual([]);
});

test('an Owner removes another active Owner\u2019s access through Remove access', async () => {
  await page.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await openDataSupportSettings(page);

  const row = page.locator(`.account-management-row[data-account-id="${OWNER_5_ID}"]`);
  await expect(row).toBeVisible();
  await row.locator('.account-management-remove').click();

  const modal = page.locator('#account-owner-action-modal');
  await expect(modal).toBeVisible();
  await expect(page.locator('#account-owner-action-title')).toHaveText('Remove access');

  await page.locator('#account-owner-action-actor-label').fill('Household Owner');
  await page.locator('#account-owner-action-subject-label').fill('Fifth Owner');
  await page.locator('#btn-account-owner-action-continue').click();
  await page.locator('#account-owner-action-password').fill(OWNER_PASSWORD);
  await page.locator('#btn-account-owner-action-password').click();

  await expect(page.locator('#account-owner-action-step-review')).toBeVisible();
  await page.locator('#btn-account-owner-action-confirm').click();
  await expect(modal).toBeHidden();

  await expect(row.locator('.setup-check-badge').filter({ hasText: 'Disabled' })).toBeVisible({ timeout: 15_000 });
  const restore = row.locator('.account-management-restore');
  await expect(restore).toBeVisible();
  await restore.click();
  const reenableModal = page.locator('#account-reenable-modal');
  await page.locator('#account-reenable-password').fill(OWNER_PASSWORD);
  await page.locator('#btn-account-reenable-password').click();
  await expect(page.locator('#account-reenable-step-review')).toBeVisible();
  await page.locator('#btn-account-reenable-confirm').click();
  await expect(reenableModal).toBeHidden();
  await expect(row.locator('.setup-check-badge').filter({ hasText: 'Active' })).toBeVisible({ timeout: 15_000 });
  await expect(row.locator('.account-management-restore')).toHaveCount(0);
});

test('Restore access confirms with password re-auth and re-enables a disabled Keeper', async () => {
  await page.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await openDataSupportSettings(page);

  const row = page.locator('.account-management-row[data-account-id="d85967a7-7a3a-4752-a463-4d6bc2a74544"]');
  await expect(row).toBeVisible();
  await expect(row.locator('.setup-check-badge').filter({ hasText: 'Disabled' })).toBeVisible();
  const restoreBtn = row.locator('.account-management-restore');
  await expect(restoreBtn).toBeVisible();

  await restoreBtn.click();
  const reenableModal = page.locator('#account-reenable-modal');
  await expect(reenableModal).toBeVisible();
  await expect(page.locator('#account-reenable-target-identity')).toContainText('disabledkeeper');
  // A wrong password shows a generic message and stays on this step.
  await page.locator('#account-reenable-password').fill('definitely-the-wrong-password');
  await page.locator('#btn-account-reenable-password').click();
  await expect(page.locator('#account-reenable-reauth-message')).toBeVisible();
  await expect(page.locator('#account-reenable-step-review')).toBeHidden();

  await page.locator('#account-reenable-password').fill(OWNER_PASSWORD);
  await page.locator('#btn-account-reenable-password').click();
  await expect(page.locator('#account-reenable-step-review')).toBeVisible();
  await page.locator('#btn-account-reenable-confirm').click();
  await expect(reenableModal).toBeHidden();

  await expect(row.locator('.setup-check-badge').filter({ hasText: 'Active' })).toBeVisible({ timeout: 15_000 });
  await expect(row.locator('.account-management-restore')).toHaveCount(0);
});

test('self remove-access clears the session cookie and redirects to /login with truthful copy', async () => {
  const selfContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await stubExternalAssets(selfContext);
  const selfPage = await selfContext.newPage();
  const login = await selfPage.request.post('/api/auth/login', { data: { email: 'fourthowner', password: OWNER_PASSWORD } });
  expect(login.ok()).toBeTruthy();

  await selfPage.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await openDataSupportSettings(selfPage);

  const row = selfPage.locator(`.account-management-row[data-account-id="${OWNER_4_ID}"]`);
  await expect(row).toBeVisible();
  await row.locator('.account-management-remove').click();

  const modal = selfPage.locator('#account-owner-action-modal');
  await expect(modal).toBeVisible();
  await expect(selfPage.locator('#account-owner-action-self-warning')).toBeVisible();

  await selfPage.locator('#account-owner-action-actor-label').fill('Fourth Owner');
  await selfPage.locator('#account-owner-action-subject-label').fill('Fourth Owner');
  await selfPage.locator('#btn-account-owner-action-continue').click();
  await selfPage.locator('#account-owner-action-password').fill(OWNER_PASSWORD);
  await selfPage.locator('#btn-account-owner-action-password').click();

  await expect(selfPage.locator('#account-owner-action-step-review')).toBeVisible();
  const confirmBtn = selfPage.locator('#btn-account-owner-action-confirm');
  const ackRow = selfPage.locator('#account-owner-action-self-ack-row');
  await expect(ackRow).toBeVisible();
  await expect(confirmBtn).toBeDisabled();
  await selfPage.locator('#account-owner-action-self-ack').check();
  await expect(confirmBtn).toBeEnabled();

  await confirmBtn.click();
  await expect(selfPage.locator('#account-owner-action-review-message')).toContainText('Signing you out', { timeout: 15_000 });

  await selfPage.waitForURL('**/login', { timeout: 15_000 });
  const cookies = await selfContext.cookies();
  expect(cookies.some(cookie => cookie.name === 'tt_session')).toBe(false);

  await selfContext.close();
});

// The definite self-action test above proves the ordinary success/pending copy paths. This proves
// the case Evergreen review flagged separately (ora-9): the confirm request's own response never
// reaching the page, immediately followed by a 401 on the follow-up roster reconciliation read.
// Critically, THIS interception never lets the DELETE reach the server at all (a true
// `route.abort()`, not a `route.fetch()` + hide-the-response trick) -- there is no server-side
// mutation here, only a coincidental 401 on the next roster read (exactly what an unrelated session
// expiry, a blocked cookie, or a second tab signing out would also produce). Auth loss alone is
// NOT commit evidence, so the fix must show a neutral "signed out, status unknown" state here --
// never the pending/complete copy the real 202/200 flows above use, and never a claim that the
// removal happened or is pending. Like the 202-pending test below, this specific interleaving
// can't be organically forced against the real, unmodified, independently-approved backend without
// a genuine race, so `page.route()` response interception stands in for those two exact server
// responses -- still real DOM/JS code running in a real browser end to end.
test('an aborted self remove-access confirm response, followed by a 401 on roster reconciliation with no server-side mutation, shows neutral signed-out copy and still redirects to /login', async () => {
  const selfContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await stubExternalAssets(selfContext);
  const selfPage = await selfContext.newPage();
  const login = await selfPage.request.post('/api/auth/login', { data: { email: 'sixthowner', password: OWNER_PASSWORD } });
  expect(login.ok()).toBeTruthy();

  await selfPage.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await openDataSupportSettings(selfPage);

  const row = selfPage.locator(`.account-management-row[data-account-id="${OWNER_6_ID}"]`);
  await expect(row).toBeVisible();
  await row.locator('.account-management-remove').click();

  const modal = selfPage.locator('#account-owner-action-modal');
  await expect(modal).toBeVisible();
  await selfPage.locator('#account-owner-action-actor-label').fill('Sixth Owner');
  await selfPage.locator('#account-owner-action-subject-label').fill('Sixth Owner');
  await selfPage.locator('#btn-account-owner-action-continue').click();
  await selfPage.locator('#account-owner-action-password').fill(OWNER_PASSWORD);
  await selfPage.locator('#btn-account-owner-action-password').click();

  await expect(selfPage.locator('#account-owner-action-step-review')).toBeVisible();
  await selfPage.locator('#account-owner-action-self-ack').check();

  // The confirm request never reaches the server at all -- a true abort, no mutation attempted.
  await selfPage.route(`**/api/auth/accounts/${OWNER_6_ID}*`, route => {
    if (route.request().method() !== 'DELETE') return route.continue();
    return route.abort('connectionreset');
  });
  // A coincidental 401 on every roster read from here on (including this same confirm click's own
  // precommit `syncAuthorityRevision` check) -- standing in for an unrelated session loss, NOT
  // evidence that the (never-sent) DELETE above committed anything.
  await selfPage.route('**/api/auth/accounts*', route => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'Local Auth session required', code: 'AUTH_REQUIRED' }) });
  });

  await selfPage.locator('#btn-account-owner-action-confirm').click();
  await expect(selfPage.locator('#account-owner-action-review-message')).toContainText('signed out', { timeout: 15_000 });
  const message = await selfPage.locator('#account-owner-action-review-message').textContent();
  // Never the real committed pending/complete copy the definite/reconciled-evidence flows use --
  // no server mutation was ever attempted here, so the UI must not imply one happened.
  expect(message).not.toContain('finishing in the background');
  expect(message).not.toMatch(/demoted|removed/i);
  expect(message).not.toMatch(/op-|operation/i);
  await expect(selfPage.locator('#btn-account-owner-action-confirm')).toBeHidden();
  await expect(selfPage.locator('#btn-account-owner-action-cancel')).toBeHidden();

  // The intercepted DELETE never actually reached the server in this simulation, so -- unlike the
  // definite self-removal test above -- `tt_session` itself is never really revoked here; this
  // asserts only the truthful client-side redirect the fix adds, not a server-side session outcome
  // this interception never produced.
  await selfPage.waitForURL('**/login', { timeout: 15_000 });

  await selfContext.close();
});

test('a pending (202) demote/remove outcome shows Access removal pending with a working Check status / Retry panel', async () => {
  const routedContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await stubExternalAssets(routedContext);
  const routedPage = await routedContext.newPage();
  const login = await routedPage.request.post('/api/auth/login', { data: { email: 'owner', password: OWNER_PASSWORD } });
  expect(login.ok()).toBeTruthy();

  // A real server response can't be forced into 202 without a genuine credentialCleanup failure
  // (see the top-of-file comment); route interception stands in for that specific server outcome
  // -- reusing keeper-1's real row purely as a stand-in "pending Owner" for this one patched
  // roster read, without mutating any real account -- while the owner-operations status/retry
  // endpoints are faked to walk through a believable phase progression to completion.
  let phase = 'sqlite_cleaned';
  await routedPage.route('**/api/auth/owner-operations/**', async route => {
    if (!route.request().url().includes('op-pending-demo')) return route.continue();
    if (route.request().method() === 'GET') {
      return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ operation_id: 'op-pending-demo', phase }) });
    }
    phase = 'complete';
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ operation_id: 'op-pending-demo', phase: 'complete' }) });
  });
  await routedPage.route('**/api/auth/accounts*', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const real = await route.fetch();
    const data = await real.json();
    // Once the faked operation completes, stop patching the roster at all -- keeper-1 reverts to
    // its real row and the fake pending row disappears, proving the pending state actually
    // resolved (rather than asserting on the transient in-place status text, which would race the
    // roster reload the app triggers as soon as it sees a completed operation).
    if (phase === 'complete') return route.continue();
    const patched = {
      ...data,
      accounts: data.accounts.map(acc => acc.id === 'keeper-1'
        ? { ...acc, id: 'pending-demo-owner', role: 'owner', username: 'pendingdemo', disabled: false, removed: false, revocation_pending: true }
        : acc)
    };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(patched) });
  });

  await routedPage.goto(`/?terrarium=${terrariumId}`, { waitUntil: 'networkidle' });
  await openDataSupportSettings(routedPage);

  const pendingRow = routedPage.locator('.account-management-row[data-account-id="pending-demo-owner"]');
  await expect(pendingRow).toBeVisible();
  await expect(pendingRow.locator('.setup-check-badge').filter({ hasText: 'Access removal pending' })).toBeVisible();
  const opInput = pendingRow.locator('.account-management-pending-op-input');
  await opInput.fill('op-pending-demo');
  await pendingRow.locator('.account-management-pending-check').click();
  await expect(pendingRow.locator('.account-management-pending-status')).toContainText(/finishing|Revoking/i);

  // Retry resolves the operation to complete, which triggers a real roster reload; the fake
  // pending row then disappears entirely (see the accounts route above) -- proving the panel's
  // Retry control actually drove the pending state to resolution rather than just changing local
  // text.
  await pendingRow.locator('.account-management-pending-retry').click();
  await expect(pendingRow).toHaveCount(0, { timeout: 15_000 });


  await routedContext.close();
});
