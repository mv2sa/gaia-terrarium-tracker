'use strict';

// Test-only Local Auth helpers that drive the real `/api/auth/*` HTTP routes (never reach into
// `lib/local-auth.js` internals) so every Arcadia API test authenticates exactly the way a real
// client would: read the setup token off disk, call `POST /api/auth/setup` once, then
// `POST /api/auth/login` for every additional session. Each login issues a brand-new session
// (see `lib/local-auth.js`'s `createSession()`), so calling `loginSession()` twice for the same
// account yields two independent cookies -- the prerequisite for any same-account, two-session
// isolation assertion.

const fs = require('fs');
const path = require('path');
const request = require('supertest');

const DEFAULT_CREDENTIALS = Object.freeze({
  username: 'keeper',
  email: 'keeper@arcadia.test',
  password: 'arcadia-testkit-password'
});

function readSetupToken(notesDir) {
  return fs.readFileSync(path.join(notesDir, 'setup-token.txt'), 'utf8').trim();
}

// Matches `lib/local-auth.js`'s `SESSION_COOKIE` constant (`tt_session`); read here as a literal
// rather than imported so this test-only helper never needs a production import from lib/.
const SESSION_COOKIE_NAME = 'tt_session';

function sessionCookieValue(setCookieHeader) {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  const match = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE_NAME}=([^;]+)`).exec(String(raw || ''));
  return match ? match[1] : null;
}

// Performs the first-run setup flow against a freshly booted `app`/`dirs` (from app-harness.js)
// and returns the admin's first session cookie plus the credentials, so a caller can log in again
// later for a second, independent session on the same account.
async function setupFirstAccount(app, dirs, overrides = {}) {
  const credentials = { ...DEFAULT_CREDENTIALS, ...overrides };
  // GET /api/auth/status is the same trigger a real first-run client performs, and is what makes
  // the server lazily write setup-token.txt to disk.
  await request(app).get('/api/auth/status');
  const setupToken = readSetupToken(dirs.notesDir);
  const response = await request(app).post('/api/auth/setup').send({
    setupToken,
    username: credentials.username,
    email: credentials.email,
    password: credentials.password,
    confirmPassword: credentials.password
  });
  if (response.status !== 200) {
    throw new Error(`Arcadia test setup failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  const cookie = response.headers['set-cookie'][0];
  return { credentials, cookie, sessionToken: sessionCookieValue(cookie), user: response.body.user };
}

// Logs in again with the same credentials, producing a second, independent session/cookie for
// the same account -- exactly what two concurrent browser tabs/devices would produce.
async function loginSession(app, credentials) {
  const response = await request(app).post('/api/auth/login').send({
    email: credentials.email,
    password: credentials.password
  });
  if (response.status !== 200) {
    throw new Error(`Arcadia test login failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  const cookie = response.headers['set-cookie'][0];
  return { cookie, sessionToken: sessionCookieValue(cookie), user: response.body.user };
}

module.exports = {
  setupFirstAccount,
  loginSession
};
