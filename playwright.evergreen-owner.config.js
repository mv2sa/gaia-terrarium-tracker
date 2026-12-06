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
const profileAuthorityDir = path.join(tempDir, 'resident-profile-authority');
const demoNotesDir = path.join(tempDir, 'demo-notes');
const evergreenStateDir = path.join(tempDir, 'evergreen-installation-state');
const sensorAuthorityDir = path.join(tempDir, 'sensor-authority');
const uploadStagingDir = path.join(tempDir, 'upload-staging');
const timelapseDir = path.join(tempDir, 'timelapse');

module.exports = defineConfig({
  testDir: './tests/evergreen-browser-owner',
  timeout: 45_000,
  fullyParallel: false,
  workers: 1,
  expect: {
    toHaveScreenshot: {
      maxDiffPixelRatio: 0.02
    }
  },
  use: {
    baseURL,
    trace: 'retain-on-failure'
  },
  webServer: {
    command: `node -e "const fs=require('fs');fs.rmSync('${tempDir}',{recursive:true,force:true});fs.mkdirSync('${notesDir}',{recursive:true,mode:0o700});" && node ${path.join(__dirname, 'tests', 'evergreen-browser-owner', 'seed-owner-keeper.js')} && BIND_HOST=127.0.0.1 PORT=${PORT} TZ=Etc/UTC LOCAL_AUTH_ENABLED=1 EVERGREEN_CUTOVER=1 NOTES_DIR=${notesDir} RESIDENT_PROFILE_AUTHORITY_DIR=${profileAuthorityDir} DEMO_NOTES_DIR=${demoNotesDir} EVERGREEN_INSTALLATION_STATE_DIR=${evergreenStateDir} SENSOR_AUTHORITY_DIR=${sensorAuthorityDir} UPLOAD_STAGING_DIR=${uploadStagingDir} TIMELAPSE_DIR=${timelapseDir} PI_API_URL='' SMTP_HOST='' SMTP_PORT='' SMTP_USER='' SMTP_PASSWORD='' SMTP_FROM='' KEEPER_AI_ENABLED='0' PUBLIC_DIR=${path.join(__dirname, 'public')} node server.js`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 30_000
  },
  projects: [{
    name: 'chromium',
    use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } }
  }]
});
