const path = require('path');
const { defineConfig, devices } = require('@playwright/test');

// Isolated browser-journey server for Evergreen EV-01A2: resident-less creation, the calm
// "No active residents" empty states, and the unavailable/ambiguous error states. `EVERGREEN_CUTOVER`
// is passed explicitly (rather than relying on the ambient server default) so this suite stays
// deterministic and intentional regardless of what the repository's own default happens to be at any
// given moment -- `=1` is the frozen explicit-compatibility value the backend contract guarantees
// stays accepted even after the production default changes.
const PORT = process.env.EVERGREEN_TEST_PORT || 3307;
const baseURL = `http://127.0.0.1:${PORT}`;
const tempDir = path.join(__dirname, 'tests', '.tmp', 'evergreen-browser');
const notesDir = path.join(tempDir, 'notes');
// Evergreen EV-02: protected resident-profile authority is a separate persistent root, a sibling
// of notesDir rather than nested inside it (see docs/backend-architecture.md and
// lib/server-wiring/runtime-constants.js), so it needs its own explicit wipe here -- otherwise a
// legacy profile saved by one browser-journey run would silently leak into the next.
const profileAuthorityDir = path.join(tempDir, 'resident-profile-authority');
const demoNotesDir = path.join(tempDir, 'demo-notes');
const evergreenStateDir = path.join(tempDir, 'evergreen-installation-state');
const sensorAuthorityDir = path.join(tempDir, 'sensor-authority');
const uploadStagingDir = path.join(tempDir, 'upload-staging');
const timelapseDir = path.join(tempDir, 'timelapse');

module.exports = defineConfig({
  testDir: './tests/evergreen-browser',
  timeout: 45_000,
  fullyParallel: false,
  workers: 1,
  reporter: [
    ['list'],
    [path.join(__dirname, 'tests', 'visual-comparison-reporter.js'), { commandId: 'test-evergreen-visual' }]
  ],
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
    // Wipe/recreate tempDir and the sibling protected-profile authority root, then run the
    // pre-boot fixture seed (writes an already-migrated "occupied" terrarium so activation
    // validates it, not migrates it) before the server itself starts -- the resident-less/
    // unavailable/ambiguous terrariums and any Evergreen EV-02 legacy profile fixtures are
    // created at runtime by the specs themselves.
    command: `node -e "const fs=require('fs');fs.rmSync('${tempDir}',{recursive:true,force:true});fs.mkdirSync('${notesDir}',{recursive:true,mode:0o700});fs.mkdirSync('${profileAuthorityDir}',{recursive:true});" && node ${path.join(__dirname, 'tests', 'evergreen-browser', 'seed-occupied-fixture.js')} && BIND_HOST=127.0.0.1 PORT=${PORT} TZ=Etc/UTC LOCAL_AUTH_ENABLED=0 EVERGREEN_CUTOVER=1 NOTES_DIR=${notesDir} RESIDENT_PROFILE_AUTHORITY_DIR=${profileAuthorityDir} DEMO_NOTES_DIR=${demoNotesDir} EVERGREEN_INSTALLATION_STATE_DIR=${evergreenStateDir} SENSOR_AUTHORITY_DIR=${sensorAuthorityDir} UPLOAD_STAGING_DIR=${uploadStagingDir} TIMELAPSE_DIR=${timelapseDir} PI_API_URL='' SMTP_HOST='' SMTP_PORT='' SMTP_USER='' SMTP_PASSWORD='' SMTP_FROM='' KEEPER_AI_ENABLED='0' PUBLIC_DIR=${path.join(__dirname, 'public')} node server.js`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 30_000
  },
  projects: [{
    name: 'chromium',
    use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } }
  }]
});
