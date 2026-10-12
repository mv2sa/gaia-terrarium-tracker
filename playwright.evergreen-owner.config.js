const path = require('path');
const { defineConfig, devices } = require('@playwright/test');

// Isolated browser-journey server for Evergreen EV-03 owner-authority transitions: EV-03A
// (Keeper -> Owner promotion) and EV-03B (Demote to Keeper / Remove access / Restore access /
// self-redirect). This runs with Local Auth ENABLED (unlike playwright.evergreen.config.js's
// LOCAL_AUTH_ENABLED=0 server) because every flow here is behind an authenticated Owner session.
// AUTH_V2 sign-in/passkeys stay off: these journeys prove the password re-auth path end to end in
// a real browser; passkey re-auth is covered deterministically at the unit/feature level (see each
// spec file's own top-of-file comment -- no WebAuthn authenticator is available in this headless
// environment). Auth v2 stays off so these journeys also prove credential cleanup works in the
// default Local Auth-only configuration.
const PORT = process.env.EVERGREEN_OWNER_TEST_PORT || 3308;
const baseURL = `http://127.0.0.1:${PORT}`;
const tempDir = path.join(__dirname, 'tests', '.tmp', 'evergreen-browser-owner');
const notesDir = path.join(tempDir, 'notes');

module.exports = defineConfig({
  testDir: './tests/evergreen-browser-owner',
  timeout: 45_000,
  fullyParallel: false,
  workers: 1,
  use: {
    baseURL,
    trace: 'retain-on-failure'
  },
  webServer: {
    command: `rm -rf ${notesDir} && mkdir -p ${notesDir} && node ${path.join(__dirname, 'tests', 'evergreen-browser-owner', 'seed-owner-keeper.js')} && PORT=${PORT} TZ=Etc/UTC LOCAL_AUTH_ENABLED=1 EVERGREEN_CUTOVER=1 NOTES_DIR=${notesDir} TIMELAPSE_DIR=${tempDir}/timelapse PUBLIC_DIR=${path.join(__dirname, 'public')} node server.js`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 30_000
  },
  projects: [{
    name: 'chromium',
    use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } }
  }]
});
