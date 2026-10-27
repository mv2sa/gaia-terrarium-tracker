const { expect, test } = require('../helpers/gandalf-browser-fixture');

async function expectNoHorizontalOverflow(page) {
  const overflow = await page.evaluate(() => ({
    body: document.body.scrollWidth,
    document: document.documentElement.scrollWidth,
    viewport: window.innerWidth
  }));
  expect(overflow.body).toBeLessThanOrEqual(overflow.viewport);
  expect(overflow.document).toBeLessThanOrEqual(overflow.viewport);
}

async function configureAccount(request, setupToken) {
  const setup = await request.post('/api/auth/setup', {
    data: {
      setupToken,
      username: 'Admin',
      email: 'admin@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    }
  });
  expect(setup.status()).toBe(200);
}

test('/recover break-glass reset layout does not overflow on narrow screens', async ({ page, request, authServer }) => {
  await configureAccount(request, authServer.setupToken);

  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/recover', { waitUntil: 'domcontentloaded' });

  await expect(page.getByRole('heading', { name: 'Reset password' })).toBeVisible();
  await expect(page).toHaveTitle('Reset password');
  await expect(page.locator('.auth-brand-eyebrow')).toHaveText('Gaia Terrarium Tracker');
  await expect(page.locator('.auth-brand-mark')).toBeVisible();
  await expect(page.locator('.auth-brand-mark .gaia-compact-mark')).toHaveCount(1);
  await expect(page.locator('body')).not.toContainText(authServer.setupToken);
  await expect(page.getByText('NOTES_DIR/setup-token.txt').first()).toBeVisible();

  await page.locator('#setupToken').fill(authServer.setupToken);
  await page.locator('#identifier').fill('admin@example.com');
  await page.locator('#password').fill('brand-new-password-456');
  await page.locator('#confirmPassword').fill('brand-new-password-456');
  await page.getByRole('button', { name: 'Show password', exact: true }).click();
  await page.getByRole('button', { name: 'Show password confirmation' }).click();
  await expectNoHorizontalOverflow(page);
});

test('/recover shows a generic invalid-token error without overflow on narrow screens', async ({ page, request, authServer }) => {
  await configureAccount(request, authServer.setupToken);

  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/recover', { waitUntil: 'domcontentloaded' });

  await page.locator('#setupToken').fill('not-the-real-token');
  await page.locator('#identifier').fill('admin@example.com');
  await page.locator('#password').fill('brand-new-password-456');
  await page.locator('#confirmPassword').fill('brand-new-password-456');
  await page.getByRole('button', { name: 'Reset password' }).click();

  await expect(page.locator('#auth-error')).toContainText('Invalid recovery token or account.');
  await expect(page.getByRole('button', { name: 'Reset password' })).toBeEnabled();
  await expectNoHorizontalOverflow(page);
});

test('/recover shows a success state without overflow after a valid reset', async ({ page, request, authServer }) => {
  await configureAccount(request, authServer.setupToken);

  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/recover', { waitUntil: 'domcontentloaded' });

  await page.locator('#setupToken').fill(authServer.setupToken);
  await page.locator('#identifier').fill('admin@example.com');
  await page.locator('#password').fill('brand-new-password-456');
  await page.locator('#confirmPassword').fill('brand-new-password-456');
  await page.getByRole('button', { name: 'Reset password' }).click();

  await expect(page.locator('#auth-success')).toContainText('Password updated.');
  // The success message must remain visible even though the form that contains its sibling
  // fields is hidden — it must NOT be a descendant of the hidden form (a `[hidden]` ancestor
  // forces `display:none` on every descendant regardless of the descendant's own styling).
  await expect(page.locator('#auth-success')).toBeVisible();
  await expect(page.locator('#recover-form')).toBeHidden();
  await expectNoHorizontalOverflow(page);
});

test('/recover discloses committed recovery when secure cleanup remains pending', async ({ page, request, authServer }) => {
  await configureAccount(request, authServer.setupToken);
  await page.route('**/api/auth/recover', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, cleanupPending: true })
  }));

  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/recover', { waitUntil: 'domcontentloaded' });
  await page.locator('#setupToken').fill(authServer.setupToken);
  await page.locator('#identifier').fill('admin@example.com');
  await page.locator('#password').fill('brand-new-password-456');
  await page.locator('#confirmPassword').fill('brand-new-password-456');
  await page.getByRole('button', { name: 'Reset password' }).click();

  await expect(page.locator('#auth-success')).toContainText('Secure cleanup will finish');
  await expect(page.locator('#auth-success')).toBeVisible();
  await expect(page.locator('#recover-form')).toBeHidden();
  await expectNoHorizontalOverflow(page);
});
