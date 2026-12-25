const { expect, test } = require('../helpers/gandalf-browser-fixture');

async function expectNoHorizontalOverflow(page) {
  const overflow = await page.evaluate(() => ({
    body: document.body.scrollWidth,
    document: document.documentElement.scrollWidth,
    viewport: window.innerWidth
  }));
  expect(overflow.body).toBeLessThanOrEqual(overflow.viewport);
  expect(overflow.document).toBeLessThanOrEqual(overflow.viewport);
  const sizes = await page.locator('input:visible, button:visible').evaluateAll(controls => controls.map(el => {
    const { width, height } = el.getBoundingClientRect();
    return Math.min(width, height);
  }));
  expect(Math.min(...sizes)).toBeGreaterThanOrEqual(44);
}

test('/login first-run create account layout does not overflow on narrow screens', async ({ page, authServer }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/login', { waitUntil: 'domcontentloaded' });

  await expect(page.getByRole('heading', { name: 'Create Account' })).toBeVisible();
  await expect(page).toHaveTitle('Create Account');
  await expect(page.locator('.auth-brand-eyebrow')).toHaveText('Gaia Terrarium Tracker');
  await expect(page.locator('.auth-brand-mark')).toBeVisible();
  await expect(page.locator('.auth-brand-mark .gaia-compact-mark')).toHaveCount(1);
  await expect(page.locator('#setup-token-field')).toBeVisible();
  await expect(page.locator('body')).not.toContainText(authServer.setupToken);

  await page.locator('#password').fill('long-enough-password');
  await page.locator('#confirmPassword').fill('long-enough-password');
  await page.getByRole('button', { name: 'Show password', exact: true }).click();
  await page.getByRole('button', { name: 'Show password confirmation' }).click();
  await expectNoHorizontalOverflow(page);
});

test('/login configured sign in layout does not overflow on narrow screens', async ({ page, request, authServer }) => {
  const setup = await request.post('/api/auth/setup', {
    data: {
      setupToken: authServer.setupToken,
      username: 'Admin',
      email: 'admin@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    }
  });
  expect(setup.status()).toBe(200);

  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/login', { waitUntil: 'domcontentloaded' });

  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(page).toHaveTitle('Sign in');
  await expect(page.locator('.auth-brand-eyebrow')).toHaveText('Gaia Terrarium Tracker');
  await expect(page.locator('#setup-token-field')).toBeHidden();
  await expect(page.locator('#confirmPassword')).toBeHidden();

  await page.locator('#password').fill('long-enough-password');
  await page.getByRole('button', { name: 'Show password', exact: true }).click();
  await expectNoHorizontalOverflow(page);
});
