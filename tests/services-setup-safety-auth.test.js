'use strict';

const path = require('path');
const { createAuthService } = require('../lib/services/auth');
const { createConfigService } = require('../lib/services/config');
const { createSetupService } = require('../lib/services/setup');
const { GAIA_COMPACT_INLINE_SVG } = require('../lib/generated/gaia-inline-mark');
const { createPiClient } = require('../lib/pi-fetch');
const { buildSetupChecks } = require('../lib/setup-checks');
const { buildOnboardingChecklist } = require('../lib/onboarding-checklist');
const { createOverviewService } = require('../lib/services/overview');
const { adaptLatestToV2 } = require('../lib/sensor-series-adapters');

const NOW = Date.parse('2026-07-10T19:00:00.000Z');
const ISO_NOW = new Date(NOW).toISOString();

function responseDouble() {
  const res = {
    headers: {},
    contentType: null,
    body: null,
    setHeader: jest.fn((key, value) => { res.headers[key] = value; return res; }),
    type: jest.fn(value => { res.contentType = value; return res; }),
    send: jest.fn(value => { res.body = value; return res; })
  };
  return res;
}

// Asserts the strict per-response CSP on a server-rendered auth page: the required directives are
// present, and the single per-response nonce authorizes EVERY inline script/style with no bare,
// external, or wrong-nonce <script>/<style> tag left that the CSP would block. Returns the nonce.
function expectStrictAuthCsp(res) {
  const csp = res.headers['Content-Security-Policy'];
  expect(csp).toEqual(expect.stringContaining("default-src 'none'"));
  expect(csp).toEqual(expect.stringContaining("connect-src 'self'"));
  expect(csp).toEqual(expect.stringContaining("form-action 'none'"));
  expect(csp).toEqual(expect.stringContaining("frame-ancestors 'none'"));
  expect(csp).toEqual(expect.stringContaining("base-uri 'none'"));
  const nonce = /'nonce-([^']+)'/.exec(csp)[1];
  expect(csp).toContain(`script-src 'nonce-${nonce}' 'strict-dynamic' 'self'`);
  expect(csp).toContain(`style-src 'nonce-${nonce}'`);
  // Every opening <script>/<style> tag must carry THIS response's nonce — no bare tag, no external
  // <script src>, and no mismatched nonce.
  const tags = res.body.match(/<(?:script|style)(?:\s[^>]*)?>/gi) || [];
  expect(tags.length).toBeGreaterThan(0);
  for (const tag of tags) {
    expect(tag).toContain(`nonce="${nonce}"`);
  }
  return nonce;
}

function setupDeps(overrides = {}) {
  const accessAllowed = new Set();
  const existingPaths = new Set(['/notes/terrariums.json']);
  const fileContents = new Map();
  const stats = new Map();
  const fsImpl = {
    constants: { W_OK: 2, R_OK: 4 },
    existsSync: jest.fn(target => existingPaths.has(target)),
    statSync: jest.fn(target => stats.get(target) || { mtimeMs: NOW }),
    readdirSync: jest.fn(() => []),
    readFileSync: jest.fn(target => fileContents.get(target) || ''),
    accessSync: jest.fn((target, mode) => {
      if (!accessAllowed.has(`${target}:${mode}`)) throw new Error('denied');
    })
  };
  const deps = {
    fs: fsImpl,
    path,
    env: {},
    notesDir: '/notes',
    timelapseDir: '/timelapse',
    publicDir: '/public',
    registryFile: '/notes/terrariums.json',
    defaultPiApiUrl: 'http://default-pi',
    setupLiveSensorTimeoutMs: 4000,
    setupRetestWindowMs: 60000,
    setupCameraFreshMs: 24 * 60 * 60 * 1000,
    setupSensorFreshMs: 30 * 60 * 1000,
    sensorContextTimeoutMs: 2500,
    createPiClient: jest.fn(() => ({ getJson: jest.fn(async () => ({ timestamp: ISO_NOW, probes: [{ timestamp: ISO_NOW }] })) })),
    buildSetupChecks: jest.fn(input => ({ source: 'passive_setup_validation', live_checks_performed: false, input })),
    loadRegistry: jest.fn(() => ({ terrariums: [] })),
    getRegistryTerrariums: jest.fn(registry => registry.terrariums || []),
    isReferenceZone: jest.fn(terrarium => !!terrarium && terrarium.role === 'reference'),
    smtpValidationCheck: jest.fn(() => ({ severity: 'info', summary: 'SMTP not configured' })),
    findLatestImage: jest.fn(() => null),
    getTerrariumPaths: jest.fn(terrariumId => ({ sensorsDir: `/sensors/${terrariumId}` })),
    getSensorTerrariumParam: jest.fn(terrarium => `sensor-${terrarium.id}`),
    piClient: { getJson: jest.fn(async () => ({ timestamp: ISO_NOW, probes: { canopy: { temp_c: 24, humidity_pct: 60 } } })) },
    loadConfig: jest.fn(terrariumId => ({ terrariumId })),
    nowMs: jest.fn(() => NOW),
    dateFactory: jest.fn(() => new Date(ISO_NOW)),
    accessAllowed,
    existingPaths,
    fileContents,
    stats
  };
  return { ...deps, ...overrides };
}

describe('auth service', () => {
  // Gaia replaces four former branding assertions:
  test('lazily creates and reuses the local auth service with live enabled flag', () => {
    let enabled = false;
    const localAuthRuntime = { service: null };
    const serviceInstance = { configured: jest.fn(() => true) };
    const ensureAuthStorage = jest.fn(() => ({ setupTokenFile: '/notes/auth/setup-token.txt' }));
    const createLocalAuthService = jest.fn(() => serviceInstance);
    const service = createAuthService({
      notesDir: '/notes',
      env: { LOCAL_AUTH_COOKIE_SECURE: '1' },
      localAuthRuntime,
      ensureAuthStorage,
      createLocalAuthService,
      localAuthEnabled: () => enabled
    });

    expect(service.localAuthEnabled()).toBe(false);
    enabled = true;
    expect(service.localAuthEnabled()).toBe(true);
    expect(service.getLocalAuthService()).toBe(serviceInstance);
    expect(service.getLocalAuthService()).toBe(serviceInstance);
    expect(ensureAuthStorage).toHaveBeenCalledTimes(1);
    expect(createLocalAuthService).toHaveBeenCalledWith({
      notesDir: '/notes',
      setupTokenFile: '/notes/auth/setup-token.txt',
      secureCookies: true
    });
  });

  test('renders setup and sign-in pages without changing the auth markup contract', () => {
    const render = configured => {
      const service = createAuthService({
        notesDir: '/notes',
        env: { LOCAL_AUTH_COOKIE_SECURE: '0' },
        localAuthRuntime: { service: null },
        ensureAuthStorage: jest.fn(() => ({ setupTokenFile: '/notes/setup-token.txt' })),
        createLocalAuthService: jest.fn(() => ({ configured: () => configured })),
        localAuthEnabled: () => true
      });
      const res = responseDouble();
      service.renderLocalAuthPage({}, res);
      return res;
    };

    const setup = render(false);
    expect(setup.headers['Cache-Control']).toBe('no-store, max-age=0');
    expectStrictAuthCsp(setup);
    expect(setup.contentType).toBe('html');
    expect(setup.body).toContain('<!doctype html>\n<html lang="en">');
    expect(setup.body).toContain('<meta name="color-scheme" content="dark">');
    expect(setup.body).toContain('<meta name="theme-color" content="#050d05">');
    expect(setup.body).toMatch(/<style nonce="[^"]+">html,body\{background:#050d05;color:#f1f8f1\}<\/style>/);
    expect(setup.body).toContain('<title>Create Account</title>');
    expect(setup.body).toContain('Create the first local admin account.');
    expect(setup.body).toContain('id="setup-token-field"');
    expect(setup.body).toContain('confirmPassword" type="password" autocomplete="new-password" minlength="12" required');

    // Reuses the generated compact Gaia mark from the app splash instead of a second auth logo.
    expect(setup.body).toContain('class="auth-brand-mark"');
    expect(setup.body).toContain('class="auth-brand-eyebrow">Gaia Terrarium Tracker</p>');
    expect(setup.body.indexOf('class="auth-brand"')).toBeLessThan(setup.body.indexOf('id="auth-title"'));

    const login = render(true);
    expect(login.body).toContain('<title>Sign in</title>');
    expectStrictAuthCsp(login);
    expect(login.body).not.toContain('Sign in to Gaia Terrarium Tracker.');
    expect(login.body).toContain('id="submit" class="auth-submit" disabled>Sign in</button>');
    expect(login.body).toContain('id="password-rule" class="muted setup-only" hidden');
    expect(login.body).toContain('id="setup-token-field" hidden');
    expect(login.body).toContain('confirmPassword" type="password" autocomplete="new-password" minlength="12" disabled');
    expect(login.body).toContain('class="auth-brand-eyebrow">Gaia Terrarium Tracker</p>');
  });

  test('every Local Auth document uses the exact generated compact mark once without an image request', () => {
    const service = createAuthService({
      notesDir: '/notes',
      env: { LOCAL_AUTH_COOKIE_SECURE: '0' },
      localAuthRuntime: { service: null },
      ensureAuthStorage: jest.fn(() => ({ setupTokenFile: '/notes/setup-token.txt' })),
      createLocalAuthService: jest.fn(() => ({ configured: () => true })),
      localAuthEnabled: () => true
    });

    for (const render of [
      service.renderLocalAuthPage,
      service.renderLocalAuthRecoveryPage,
      service.renderInvitationAcceptPage,
      service.renderPasswordResetPage,
      service.renderPasswordResetRequestPage
    ]) {
      const res = responseDouble();
      render({}, res);
      expect(res.body).toContain(GAIA_COMPACT_INLINE_SVG);
      expect(res.body.split('class="gaia-compact-mark"')).toHaveLength(2);
      expect(res.body).not.toContain('<img');
      expect(res.headers['Content-Security-Policy']).not.toContain('img-src');
    }
  });

  test('renders the interim break-glass recovery page without constructing the local auth service', () => {
    const ensureAuthStorage = jest.fn(() => { throw new Error('renderLocalAuthRecoveryPage must not need the auth service.'); });
    const createLocalAuthService = jest.fn(() => { throw new Error('renderLocalAuthRecoveryPage must not need the auth service.'); });
    const service = createAuthService({
      notesDir: '/notes',
      env: { LOCAL_AUTH_COOKIE_SECURE: '0' },
      localAuthRuntime: { service: null },
      ensureAuthStorage,
      createLocalAuthService,
      localAuthEnabled: () => true
    });
    const res = responseDouble();
    service.renderLocalAuthRecoveryPage({}, res);

    expect(ensureAuthStorage).not.toHaveBeenCalled();
    expect(createLocalAuthService).not.toHaveBeenCalled();
    expect(res.headers['Cache-Control']).toBe('no-store, max-age=0');
    expectStrictAuthCsp(res);
    expect(res.contentType).toBe('html');
    expect(res.body).toContain('<!doctype html>\n<html lang="en">');
    expect(res.body).toContain('<title>Reset password</title>');
    expect(res.body).toContain('<h1 id="auth-title">Reset password</h1>');
    expect(res.body).toContain('class="auth-brand-eyebrow">Gaia Terrarium Tracker</p>');
    expect(res.body.indexOf('class="auth-brand"')).toBeLessThan(res.body.indexOf('id="auth-title"'));
    expect(res.body).toContain('NOTES_DIR/setup-token.txt');
    expect(res.body).toContain('The token is never shown on this page.');
    expect(res.body).toContain('id="setupToken" name="setupToken" autocomplete="one-time-code" required');
    expect(res.body).not.toMatch(/id="setupToken"[^>]*value=/);
    expect(res.body).toContain('id="identifier" name="identifier" type="text" autocomplete="username" required');
    expect(res.body).toContain('confirmPassword" type="password" autocomplete="new-password" minlength="12" required');
    expect(res.body).toContain('Password must be at least 12 characters.');
    expect(res.body).toContain('id="auth-success"');
    // The success status message must NOT be a descendant of the form the client hides on
    // success (`form.hidden = true`): a `[hidden]` ancestor forces `display:none` on every
    // descendant, so nesting #auth-success inside #recover-form would silently hide the
    // "Password updated." confirmation the instant it is shown.
    expect(res.body.indexOf('</form>')).toBeLessThan(res.body.indexOf('id="auth-success"'));
    expect(res.body).toContain('/api/auth/recover');
    expect(res.body).toContain('data.cleanupPending');
    expect(res.body).toContain('href="/login"');
    expect(res.body).toContain('<svg class="eye-open"');
    expect(res.body).toContain('<svg class="eye-closed"');
    expect(res.body).not.toContain('👁');

    // First-paint contract placement backstop: check-design-drift.js only rigorously validates
    // the FIRST `<!doctype html>` template it finds in lib/services/auth.js, so this test
    // independently re-asserts the same ordering (charset -> viewport -> critical contract ->
    // any <style>/<script>) for this SECOND template.
    const charsetAt = res.body.indexOf('<meta charset="utf-8">');
    const viewportAt = res.body.indexOf('name="viewport"');
    const contractAt = res.body.indexOf('<meta name="color-scheme" content="dark">');
    const themeColorAt = res.body.indexOf('<meta name="theme-color" content="#050d05">');
    const firstStyleAt = res.body.indexOf('<style');
    expect(charsetAt).toBeGreaterThan(-1);
    expect(charsetAt).toBeLessThan(viewportAt);
    expect(viewportAt).toBeLessThan(contractAt);
    expect(contractAt).toBeLessThan(themeColorAt);
    expect(themeColorAt).toBeLessThan(firstStyleAt);
  });

  test('renders the invitation accept page', () => {
    const service = createAuthService({
      notesDir: '/notes',
      env: { LOCAL_AUTH_COOKIE_SECURE: '0' },
      localAuthRuntime: { service: null },
      ensureAuthStorage: jest.fn(),
      createLocalAuthService: jest.fn(),
      localAuthEnabled: () => true
    });
    const res = responseDouble();
    service.renderInvitationAcceptPage({}, res);

    expect(res.headers['Cache-Control']).toBe('no-store, max-age=0');
    expectStrictAuthCsp(res);
    expect(res.contentType).toBe('html');
    expect(res.body).toContain('<!doctype html>\n<html lang="en">');
    expect(res.body).toContain('<title>Activate account</title>');
    expect(res.body).toContain('<h1 id="auth-title">Activate account</h1>');
    expect(res.body).toContain(GAIA_COMPACT_INLINE_SVG);
    expect(res.body).toContain('id="activate-form"');
    expect(res.body).toContain('id="auth-error"');
    expect(res.body).toContain('id="auth-success"');
    expect(res.body).toContain('/api/auth/invitations/activate');
    expect(res.body).not.toContain('token='); // does not contain raw token

    const charsetAt = res.body.indexOf('<meta charset="utf-8">');
    const viewportAt = res.body.indexOf('name="viewport"');
    const contractAt = res.body.indexOf('<meta name="color-scheme" content="dark">');
    const themeColorAt = res.body.indexOf('<meta name="theme-color" content="#050d05">');
    const firstStyleAt = res.body.indexOf('<style');
    expect(charsetAt).toBeGreaterThan(-1);
    expect(charsetAt).toBeLessThan(viewportAt);
    expect(viewportAt).toBeLessThan(contractAt);
    expect(contractAt).toBeLessThan(themeColorAt);
    expect(themeColorAt).toBeLessThan(firstStyleAt);
  });

  test('renders the password reset page', () => {
    const service = createAuthService({
      notesDir: '/notes',
      env: { LOCAL_AUTH_COOKIE_SECURE: '0' },
      localAuthRuntime: { service: null },
      ensureAuthStorage: jest.fn(),
      createLocalAuthService: jest.fn(),
      localAuthEnabled: () => true
    });
    const res = responseDouble();
    service.renderPasswordResetPage({}, res);

    expect(res.headers['Cache-Control']).toBe('no-store, max-age=0');
    expectStrictAuthCsp(res);
    expect(res.contentType).toBe('html');
    expect(res.body).toContain('<!doctype html>\n<html lang="en">');
    expect(res.body).toContain('<title>Reset password</title>');
    expect(res.body).toContain('<h1 id="auth-title">Reset password</h1>');
    expect(res.body).toContain(GAIA_COMPACT_INLINE_SVG);
    expect(res.body).toContain('id="reset-form"');
    expect(res.body).toContain('id="auth-error"');
    expect(res.body).toContain('id="auth-success"');
    expect(res.body).toContain('/api/auth/reset-complete');
    expect(res.body).not.toContain('token='); // does not contain raw token

    const charsetAt = res.body.indexOf('<meta charset="utf-8">');
    const viewportAt = res.body.indexOf('name="viewport"');
    const contractAt = res.body.indexOf('<meta name="color-scheme" content="dark">');
    const themeColorAt = res.body.indexOf('<meta name="theme-color" content="#050d05">');
    const firstStyleAt = res.body.indexOf('<style');
    expect(charsetAt).toBeGreaterThan(-1);
    expect(charsetAt).toBeLessThan(viewportAt);
    expect(viewportAt).toBeLessThan(contractAt);
    expect(contractAt).toBeLessThan(themeColorAt);
    expect(themeColorAt).toBeLessThan(firstStyleAt);
  });

  test('renders the password reset REQUEST page (non-enumerating self-service entry)', () => {
    const service = createAuthService({
      notesDir: '/notes',
      env: { LOCAL_AUTH_COOKIE_SECURE: '0' },
      localAuthRuntime: { service: null },
      ensureAuthStorage: jest.fn(),
      createLocalAuthService: jest.fn(),
      localAuthEnabled: () => true
    });
    const res = responseDouble();
    service.renderPasswordResetRequestPage({}, res);

    expect(res.headers['Cache-Control']).toBe('no-store, max-age=0');
    expectStrictAuthCsp(res);
    expect(res.contentType).toBe('html');
    expect(res.body).toContain('<title>Reset your password</title>');
    expect(res.body).toContain('id="request-form"');
    expect(res.body).toContain('id="identifier"');
    expect(res.body).toContain('/api/auth/reset-request');
    // Points to the setup-token break-glass as the fallback and back to sign in.
    expect(res.body).toContain('href="/recover"');
    expect(res.body).toContain('href="/login"');
    // No token is ever involved on this page.
    expect(res.body).not.toContain('token=');
  });

  test('embeds shared nonce-inlined field validation and keeps generic auth errors form-level (#286)', () => {
    const service = createAuthService({
      notesDir: '/notes',
      env: { LOCAL_AUTH_COOKIE_SECURE: '0' },
      localAuthRuntime: { service: null },
      ensureAuthStorage: jest.fn(() => ({ setupTokenFile: '/notes/setup-token.txt' })),
      createLocalAuthService: jest.fn(() => ({ configured: () => true })),
      localAuthEnabled: () => true
    });

    const login = responseDouble();
    service.renderLocalAuthPage({}, login);
    // The field-validation helper is inlined (never imported) so the strict nonce CSP holds.
    expect(login.body).toContain('function setAuthFieldError');
    expect(login.body).toContain('function clearAuthFieldError');
    expect(login.body).toContain('function reportRequiredAuthFields');
    expect(login.body).toContain("'auth-field-error'");
    expect(login.body).toContain("bindAuthFieldClearing(['setupToken', 'username', 'email', 'password', 'confirmPassword'])");
    // The form-level region stays for generic server responses.
    expect(login.body).toContain('id="auth-error"');
    // The inlined helper tokenizes aria-describedby by space (no regex) so it survives embedding.
    expect(login.body).toContain(".split(' ').filter(Boolean)");

    const recover = responseDouble();
    service.renderLocalAuthRecoveryPage({}, recover);
    expect(recover.body).toContain("{ id: 'setupToken', message: 'Enter the current setup token.' }");
    expect(recover.body).toContain('function setAuthFieldError');

    const request = responseDouble();
    service.renderPasswordResetRequestPage({}, request);
    // reset-request gets novalidate + minimal inline required feedback (response stays generic).
    expect(request.body).toContain('id="request-form" method="post" novalidate');
    expect(request.body).toContain("reportRequiredAuthFields([{ id: 'identifier'");
  });
});

describe('config and safety services', () => {
  test('loads defaults, logs malformed config, and saves normalized config', () => {
    const files = new Map();
    const dirs = new Set();
    const fsImpl = {
      existsSync: jest.fn(target => files.has(target) || dirs.has(target)),
      readFileSync: jest.fn(target => files.get(target)),
      mkdirSync: jest.fn(target => { dirs.add(target); }),
      writeFileSync: jest.fn((target, content) => { files.set(target, content); })
    };
    const logger = { error: jest.fn() };
    const withConfigDefaults = jest.fn(config => ({ defaulted: true, ...config }));
    const service = createConfigService({
      fs: fsImpl,
      writeDurably: fsImpl.writeFileSync,
      getTerrariumPaths: id => ({ configFile: `/notes/${id}/config.json`, notesDir: `/notes/${id}` }),
      withConfigDefaults,
      defaultUploadInstructions: 'upload safely',
      logger
    });

    files.set('/notes/a/config.json', '{"analysisMode":"cv","batchHour":7}');
    expect(service.loadConfig('a')).toEqual({ defaulted: true, analysisMode: 'cv', batchHour: 7 });
    files.set('/notes/a/config.json', '{bad');
    expect(service.loadConfig('a')).toEqual({ defaulted: true });
    expect(logger.error).toHaveBeenCalledWith('Error parsing config:', expect.any(Error));
    files.delete('/notes/a/config.json');
    expect(service.loadConfig('a')).toEqual({ defaulted: true });

    service.saveConfig({ analysisMode: 'llm', batchHour: 21 }, 'a');
    expect(fsImpl.mkdirSync).toHaveBeenCalledWith('/notes/a', { recursive: true });
    expect(JSON.parse(files.get('/notes/a/config.json'))).toEqual({ defaulted: true, analysisMode: 'llm', batchHour: 21 });
    fsImpl.mkdirSync.mockClear();
    service.saveConfig({ analysisMode: 'cv' }, 'a');
    expect(fsImpl.mkdirSync).not.toHaveBeenCalled();
  });

});
