'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

function makeApp() {
  jest.resetModules();
  const root = trackTempDir(path.join(os.tmpdir(), 'auth-server-'));
  process.env.LOCAL_AUTH_ENABLED = '1';
  process.env.NOTES_DIR = path.join(root, 'notes');
  process.env.TIMELAPSE_DIR = path.join(root, 'timelapse');
  process.env.PUBLIC_DIR = path.join(root, 'public');
  fs.mkdirSync(path.join(process.env.NOTES_DIR, 'primary'), { recursive: true });
  fs.mkdirSync(process.env.TIMELAPSE_DIR, { recursive: true });
  fs.mkdirSync(process.env.PUBLIC_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), JSON.stringify({
    default_terrarium: 'primary',
    terrariums: [{ id: 'primary', name: 'Primary', species: 'Example species', theme: 'tropical', has_sensors: false, has_camera: false }]
  }), 'utf8');
  return { app: require('../server'), root };
}

async function readSetupToken(app, root) {
  await request(app).get('/api/auth/status');
  return fs.readFileSync(path.join(root, 'notes', 'setup-token.txt'), 'utf8').trim();
}

afterEach(() => {
  delete process.env.LOCAL_AUTH_ENABLED;
  delete process.env.LOCAL_AUTH_COOKIE_SECURE;
  delete process.env.LOCAL_AUTH_STYLEGUIDE_BYPASS;
  delete process.env.IMAGE_VERSION;
  delete process.env.IMAGE_REVISION;
  delete process.env.APP_DATA_FORMAT_VERSION;
});

describe('Local Auth server gate', () => {
  test('requires auth for API routes while exposing login and auth status', async () => {
    const { app, root } = makeApp();
    const blocked = await request(app).get('/api/config');
    expect(blocked.status).toBe(401);
    expect(blocked.body.code).toBe('AUTH_REQUIRED');
    const trendsExport = await request(app).get('/api/sensor-trends/export?terrarium=primary&format=csv');
    expect(trendsExport.status).toBe(401);
    expect(trendsExport.headers['cache-control']).toBe('private, no-store');
    expect(trendsExport.headers['content-disposition']).toBeUndefined();
    const blockedOracle = await request(app).get('/api/oracle/providers');
    expect(blockedOracle.status).toBe(401);
    expect(blockedOracle.body.code).toBe('AUTH_REQUIRED');

    const login = await request(app).get('/login');
    expect(login.status).toBe(200);
    expect(login.text).toContain('<title>Create Account</title>');
    expect(login.text).toContain('<h1 id="auth-title">Create Account</h1>');
    expect(login.text).toContain('Email or username');
    expect(login.text).toContain('confirmPassword');
    expect(login.text).toContain('Password must be at least 12 characters.');
    expect(login.text).toContain('NOTES_DIR/setup-token.txt');
    expect(login.text).toContain('The token is never shown on this page.');
    expect(login.text).toContain('<svg class="eye-open"');
    expect(login.text).toContain('<svg class="eye-closed"');
    expect(login.text).not.toContain(fs.readFileSync(path.join(root, 'notes', 'setup-token.txt'), 'utf8').trim());
    expect(login.text).not.toContain('salted scrypt hash');
    expect(login.text).not.toContain('👁');
    expect(login.text).not.toContain('known-token');

    const status = await request(app).get('/api/auth/status');
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ enabled: true, configured: false, authenticated: false });
    const staleTerrariumStatus = await request(app).get('/api/auth/status?terrarium=missing-terrarium');
    expect(staleTerrariumStatus.status).toBe(200);
    const weirdPath = await request(app).get('/api/auth/../api/config');
    expect(weirdPath.status).toBe(401);
    expect(weirdPath.body.code).toBe('AUTH_REQUIRED');
  });

  test('serves privacy-safe build metadata before auth setup without creating auth storage', async () => {
    process.env.IMAGE_VERSION = '2.1.0-beta.1';
    process.env.IMAGE_REVISION = 'abc123';
    process.env.APP_DATA_FORMAT_VERSION = '2';
    const { app, root } = makeApp();

    const response = await request(app).get('/API/version/');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      version: '2.1.0-beta.1',
      revision: 'abc123',
      appDataFormatVersion: 2,
      uptimeSeconds: expect.any(Number)
    });
    expect(Object.keys(response.body).sort()).toEqual([
      'appDataFormatVersion',
      'revision',
      'uptimeSeconds',
      'version'
    ]);
    expect(JSON.stringify(response.body)).not.toContain(root);
    expect(JSON.stringify(response.body)).not.toContain('ghcr.io');
    expect(fs.existsSync(path.join(root, 'notes', 'setup-token.txt'))).toBe(false);
  });

  test('sets up first admin, authenticates API requests, and logs out', async () => {
    const { app, root } = makeApp();
    const setupToken = await readSetupToken(app, root);
    const setup = await request(app).post('/api/auth/setup').send({
      setupToken,
      username: 'Admin',
      email: 'admin@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    });
    expect(setup.status).toBe(200);
    expect(setup.body).toMatchObject({ configured: true, user: { username: 'admin', email: 'admin@example.com', role: 'owner' } });
    expect(JSON.stringify(setup.body)).not.toContain(setupToken);
    const cookie = setup.headers['set-cookie'][0];
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');

    const authed = await request(app).get('/api/config').set('Cookie', cookie);
    expect(authed.status).toBe(200);

    const status = await request(app).get('/api/auth/status').set('Cookie', cookie);
    expect(status.body).toMatchObject({ configured: true, authenticated: true, user: { username: 'admin' } });

    const logout = await request(app).post('/api/auth/logout').set('Cookie', cookie);
    expect(logout.status).toBe(200);
    expect(logout.headers['set-cookie'][0]).toContain('Max-Age=0');
    const after = await request(app).get('/api/config').set('Cookie', cookie);
    expect(after.status).toBe(401);
  });

  test('rejects invalid setup and repeated setup without leaking configured accounts', async () => {
    const { app, root } = makeApp();
    expect((await request(app).post('/api/auth/setup').send({
      setupToken: 'wrong',
      username: 'Admin',
      email: 'admin@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    })).status).toBe(401);

    const setupToken = await readSetupToken(app, root);
    const invalidEmail = await request(app).post('/api/auth/setup').send({
      setupToken,
      username: 'Admin',
      email: 'not-email',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    });
    expect(invalidEmail.status).toBe(400);
    expect(invalidEmail.body.code).toBe('INVALID_EMAIL');

    expect((await request(app).post('/api/auth/setup').send({
      setupToken,
      username: 'Admin',
      email: 'admin@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    })).status).toBe(200);
    const second = await request(app).post('/api/auth/setup').send({
      setupToken,
      username: 'Other',
      email: 'other@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('AUTH_ALREADY_CONFIGURED');
  });

  test('invalid local setup fields never consume setup attempts or create an account', async () => {
    const { app, root } = makeApp();
    const setupToken = await readSetupToken(app, root);
    const valid = { setupToken, username: 'Owner', email: 'owner@example.test',
      password: 'sample password', confirmPassword: 'sample password' };
    for (const username of ['x', 'aa', '_name', 'a b', 'x'.repeat(121), 'a#b']) {
      const invalid = await request(app).post('/api/auth/setup').send({ ...valid, username });
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe('INVALID_USERNAME');
    }
    await request(app).post('/api/auth/setup').send({ ...valid, password: 'short', confirmPassword: 'short' }).expect(400);
    const status = await request(app).get('/api/auth/status').expect('Cache-Control', /no-store/);
    expect(status.body.configured).toBe(false);
    await request(app).post('/api/auth/setup').send(valid).expect(200);
  });

  // Real password hashing across both setups and the login attempts can exceed Jest's default timeout.
  test('logs in with password and rate-limits repeated account failures', async () => {
    const { app, root } = makeApp();
    const setupToken = await readSetupToken(app, root);
    await request(app).post('/api/auth/setup').send({
      setupToken,
      username: 'Admin',
      email: 'admin@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    });

    for (let i = 0; i < 8; i += 1) {
      const failed = await request(app).post('/api/auth/login').send({ email: 'admin@example.com', password: 'wrong-password' });
      expect([401, 429]).toContain(failed.status);
    }
    const limited = await request(app).post('/api/auth/login').send({ email: 'admin@example.com', password: 'wrong-password' });
    expect(limited.status).toBe(429);

    const fresh = makeApp();
    const freshToken = await readSetupToken(fresh.app, fresh.root);
    await request(fresh.app).post('/api/auth/setup').send({
      setupToken: freshToken,
      username: 'Admin',
      email: 'admin@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    });
    const login = await request(fresh.app).post('/api/auth/login').send({ email: 'admin@example.com', password: 'long-enough-password' });
    expect(login.status).toBe(200);
    expect(login.headers['set-cookie'][0]).toContain('tt_session=');
    const loginPage = await request(fresh.app).get('/login');
    expect(loginPage.text).toContain('<title>Sign in</title>');
    expect(loginPage.text).toContain('<h1 id="auth-title">Sign in</h1>');
  }, 15000);

  test('redirects browser page requests and allows explicit style-guide test bypass', async () => {
    let made = makeApp();
    expect((await request(made.app).get('/').set('Accept', 'text/html')).status).toBe(302);
    const asset = '/style-guide.js';
    fs.writeFileSync(path.join(made.root, 'public', 'style-guide.js'), '// guide fixture');
    expect([302, 401]).toContain((await request(made.app).get(asset)).status);
    process.env.LOCAL_AUTH_STYLEGUIDE_BYPASS = '1';
    made = makeApp();
    fs.writeFileSync(path.join(made.root, 'public', 'style-guide.js'), '// guide fixture');
    expect((await request(made.app).get(asset)).text).toBe('// guide fixture');
    expect([302, 401]).toContain((await request(made.app).get('/app.js')).status);
    const styleGuide = await request(made.app).get('/style-guide');
    expect([200, 404]).toContain(styleGuide.status);
    expect(styleGuide.status).not.toBe(302);
    const components = await request(made.app).get('/components.js');
    expect(components.status).not.toBe(302);
    expect(components.status).not.toBe(401);
  });
});

describe('Local Auth break-glass recovery', () => {
  async function setUpAccount(app, root) {
    const setupToken = await readSetupToken(app, root);
    await request(app).post('/api/auth/setup').send({
      setupToken,
      username: 'Admin',
      email: 'admin@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    });
    return setupToken;
  }

  function readAuthFile(root, name) {
    return fs.readFileSync(path.join(root, 'notes', 'auth', name), 'utf8');
  }

  test('/recover is reachable while unauthenticated and never leaks the setup token', async () => {
    const { app, root } = makeApp();
    const setupToken = await setUpAccount(app, root);

    const page = await request(app).get('/recover');
    expect(page.status).toBe(200);
    expect(page.headers['cache-control']).toBe('no-store, max-age=0');
    expect(page.text).toContain('<title>Reset password</title>');
    expect(page.text).toContain('<h1 id="auth-title">Reset password</h1>');
    expect(page.text).toContain('NOTES_DIR/setup-token.txt');
    expect(page.text).toContain('The token is never shown on this page.');
    expect(page.text).toContain('id="setupToken" name="setupToken" autocomplete="one-time-code" required');
    expect(page.text).toContain('id="identifier" name="identifier" type="text" autocomplete="username" required');
    expect(page.text).toContain('<svg class="eye-open"');
    expect(page.text).toContain('<svg class="eye-closed"');
    expect(page.text).not.toContain(setupToken);
    expect(page.text).not.toContain('👁');
  });

  test('completes an end-to-end recovery cycle: rotates the password, revokes sessions, and rotates the setup token', async () => {
    const { app, root } = makeApp();
    const oldToken = await setUpAccount(app, root);
    const login = await request(app).post('/api/auth/login').send({
      email: 'admin@example.com',
      password: 'long-enough-password'
    });
    const oldCookie = login.headers['set-cookie'][0];
    expect((await request(app).get('/api/config').set('Cookie', oldCookie)).status).toBe(200);

    const recovered = await request(app).post('/api/auth/recover').send({
      setupToken: oldToken,
      identifier: 'admin@example.com',
      password: 'brand-new-password-456',
      confirmPassword: 'brand-new-password-456'
    });
    expect(recovered.status).toBe(200);
    expect(recovered.body).toEqual({ success: true });
    expect(recovered.headers['set-cookie']).toBeUndefined();
    expect(JSON.stringify(recovered.body)).not.toContain(oldToken);

    // Every prior session for this owner is revoked.
    expect((await request(app).get('/api/config').set('Cookie', oldCookie)).status).toBe(401);

    // The old password no longer works; the new one does.
    const oldPasswordLogin = await request(app).post('/api/auth/login').send({
      email: 'admin@example.com',
      password: 'long-enough-password'
    });
    expect(oldPasswordLogin.status).toBe(401);
    const newPasswordLogin = await request(app).post('/api/auth/login').send({
      email: 'admin@example.com',
      password: 'brand-new-password-456'
    });
    expect(newPasswordLogin.status).toBe(200);

    // setup-token.txt was rotated to a new high-entropy value at mode 0600, and the old token
    // can never be replayed for a further recovery.
    const newToken = fs.readFileSync(path.join(root, 'notes', 'setup-token.txt'), 'utf8').trim();
    expect(newToken).not.toBe(oldToken);
    expect(newToken.length).toBeGreaterThanOrEqual(32);
    expect(fs.statSync(path.join(root, 'notes', 'setup-token.txt')).mode & 0o777).toBe(0o600);

    const staleTokenRetry = await request(app).post('/api/auth/recover').send({
      setupToken: oldToken,
      identifier: 'admin@example.com',
      password: 'another-password-789',
      confirmPassword: 'another-password-789'
    });
    expect(staleTokenRetry.status).toBe(401);
    expect(staleTokenRetry.body.code).toBe('INVALID_RECOVERY_REQUEST');

    // The freshly rotated token itself works for a subsequent recovery.
    const secondRecovery = await request(app).post('/api/auth/recover').send({
      setupToken: newToken,
      identifier: 'admin@example.com',
      password: 'another-password-789',
      confirmPassword: 'another-password-789'
    });
    expect(secondRecovery.status).toBe(200);

    // No pending crash-recovery marker is left behind after a clean run, and the audit log
    // captured sanitized events only (no plaintext token or password).
    expect(fs.existsSync(path.join(root, 'notes', 'auth', 'recovery-transaction.json'))).toBe(false);
    const auditLog = readAuthFile(root, 'recovery-audit.log');
    expect(auditLog).toContain('"event":"local_auth_recovery"');
    expect(auditLog).toContain('"outcome":"success"');
    expect(auditLog).not.toContain(oldToken);
    expect(auditLog).not.toContain(newToken);
    expect(auditLog).not.toContain('long-enough-password');
    expect(auditLog).not.toContain('brand-new-password-456');
    expect(fs.statSync(path.join(root, 'notes', 'auth', 'recovery-audit.log')).mode & 0o777).toBe(0o600);
  });

  test('returns the same generic response for a wrong token and an unknown identifier (non-enumerating)', async () => {
    const { app, root } = makeApp();
    const setupToken = await setUpAccount(app, root);

    const wrongToken = await request(app).post('/api/auth/recover').send({
      setupToken: 'not-the-real-token',
      identifier: 'admin@example.com',
      password: 'brand-new-password-456',
      confirmPassword: 'brand-new-password-456'
    });
    const unknownIdentifier = await request(app).post('/api/auth/recover').send({
      setupToken,
      identifier: 'nobody@example.com',
      password: 'brand-new-password-456',
      confirmPassword: 'brand-new-password-456'
    });

    expect(wrongToken.status).toBe(401);
    expect(unknownIdentifier.status).toBe(401);
    expect(wrongToken.body).toEqual(unknownIdentifier.body);
    expect(wrongToken.body.code).toBe('INVALID_RECOVERY_REQUEST');
    expect(wrongToken.headers['set-cookie']).toBeUndefined();
    expect(unknownIdentifier.headers['set-cookie']).toBeUndefined();

    // The setup token is untouched by either rejected attempt.
    expect(fs.readFileSync(path.join(root, 'notes', 'setup-token.txt'), 'utf8').trim()).toBe(setupToken);
  });

  test('rejects mismatched confirmation and weak new passwords without touching sessions or the token', async () => {
    const { app, root } = makeApp();
    const setupToken = await setUpAccount(app, root);
    const login = await request(app).post('/api/auth/login').send({
      email: 'admin@example.com',
      password: 'long-enough-password'
    });
    const cookie = login.headers['set-cookie'][0];

    const mismatched = await request(app).post('/api/auth/recover').send({
      setupToken,
      identifier: 'admin@example.com',
      password: 'brand-new-password-456',
      confirmPassword: 'does-not-match'
    });
    expect(mismatched.status).toBe(400);
    expect(mismatched.body.code).toBe('PASSWORD_CONFIRMATION_MISMATCH');

    const weak = await request(app).post('/api/auth/recover').send({
      setupToken,
      identifier: 'admin@example.com',
      password: 'short',
      confirmPassword: 'short'
    });
    expect(weak.status).toBe(400);
    expect(weak.body.code).toBe('WEAK_PASSWORD');

    // Neither validation failure revoked the still-active session or rotated the token.
    expect((await request(app).get('/api/config').set('Cookie', cookie)).status).toBe(200);
    expect(fs.readFileSync(path.join(root, 'notes', 'setup-token.txt'), 'utf8').trim()).toBe(setupToken);
  });

  test('rate-limits repeated recovery attempts for the same identifier', async () => {
    const { app, root } = makeApp();
    const setupToken = await setUpAccount(app, root);

    for (let i = 0; i < 5; i += 1) {
      const attempt = await request(app).post('/api/auth/recover').send({
        setupToken: 'wrong-token',
        identifier: 'admin@example.com',
        password: 'brand-new-password-456',
        confirmPassword: 'brand-new-password-456'
      });
      expect(attempt.status).toBe(401);
    }
    const limited = await request(app).post('/api/auth/recover').send({
      setupToken,
      identifier: 'admin@example.com',
      password: 'brand-new-password-456',
      confirmPassword: 'brand-new-password-456'
    });
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('AUTH_RATE_LIMITED');
  });
});

describe('Invitation accept page', () => {
  test('/accept-invite is reachable while unauthenticated and does not contain the raw token', async () => {
    const { app } = makeApp();
    const response = await request(app).get('/accept-invite?token=v1.test-token-123');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store, max-age=0');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.text).toContain('<title>Activate account</title>');
    expect(response.text).toContain('<h1 id="auth-title">Activate account</h1>');
    expect(response.text).toContain('/api/auth/invitations/activate');
    expect(response.text).not.toContain('v1.test-token-123');
  });

  test('/accept-invite shows missing token message if no token is provided', async () => {
    const { app } = makeApp();
    const response = await request(app).get('/accept-invite');
    expect(response.status).toBe(200);
    expect(response.text).toContain('This invitation link is missing its token.');
  });
});
