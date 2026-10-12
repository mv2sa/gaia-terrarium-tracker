const fs = require('fs');
const path = require('path');
const { expect, test } = require('@playwright/test');

const notesDir = path.join(__dirname, '.tmp', 'notes');
const setupTokenFile = path.join(notesDir, 'setup-token.txt');

function resetAuthStorage(setupToken) {
  fs.rmSync(notesDir, { recursive: true, force: true });
  fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(setupTokenFile, `${setupToken}\n`, { encoding: 'utf8', mode: 0o600 });
}

async function expectNoHorizontalOverflow(page) {
  const overflow = await page.evaluate(() => ({
    body: document.body.scrollWidth,
    document: document.documentElement.scrollWidth,
    viewport: window.innerWidth
  }));
  expect(overflow.body).toBeLessThanOrEqual(overflow.viewport);
  expect(overflow.document).toBeLessThanOrEqual(overflow.viewport);
}

test('/login first-run create account layout does not overflow on narrow screens', async ({ page }) => {
  resetAuthStorage('first-run-token');
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/login', { waitUntil: 'domcontentloaded' });

  await expect(page.getByRole('heading', { name: 'Create Account' })).toBeVisible();
  await expect(page).toHaveTitle('Create Account');
  await expect(page.locator('.auth-brand-eyebrow')).toHaveText('Gaia Terrarium Tracker');
  await expect(page.locator('.auth-brand-mark')).toBeVisible();
  await expect(page.locator('.auth-brand-mark .gaia-compact-mark')).toHaveCount(1);
  await expect(page.locator('#setup-token-field')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('first-run-token');

  await page.locator('#password').fill('long-enough-password');
  await page.locator('#confirmPassword').fill('long-enough-password');
  await page.getByRole('button', { name: 'Show password', exact: true }).click();
  await page.getByRole('button', { name: 'Show password confirmation' }).click();
  await expectNoHorizontalOverflow(page);
});

test('/login configured sign in layout does not overflow on narrow screens', async ({ page, request }) => {
  const setupToken = 'configured-token';
  resetAuthStorage(setupToken);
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
