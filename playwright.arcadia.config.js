const path = require('path');
const { defineConfig, devices } = require('@playwright/test');

const PORT = process.env.ARCADIA_TEST_PORT || 3305;
const baseURL = `http://127.0.0.1:${PORT}`;
const tempDir = path.join(__dirname, 'tests', '.tmp', 'arcadia-browser');
const notesDir = path.join(tempDir, 'notes');
const demoNotesDir = path.join(tempDir, 'demo-notes');

module.exports = defineConfig({
  testDir: './tests/arcadia-browser',
  testIgnore: '**/ui-review*.js',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [
    ['list'],
    [path.join(__dirname, 'tests', 'visual-comparison-reporter.js'), { commandId: 'test-arcadia-visual' }]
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
    command: `node -e "const fs=require('fs');fs.rmSync('${tempDir}',{recursive:true,force:true});fs.mkdirSync('${notesDir}',{recursive:true,mode:0o700});fs.writeFileSync('${notesDir}/setup-token.txt','arcadia-browser-token\\n',{encoding:'utf8',mode:0o600});" && BIND_HOST=127.0.0.1 PORT=${PORT} LOCAL_AUTH_ENABLED=1 LOCAL_AUTH_COOKIE_SECURE=0 NOTES_DIR=${notesDir} DEMO_NOTES_DIR=${demoNotesDir} RESIDENT_PROFILE_AUTHORITY_DIR=${tempDir}/resident-profile-authority EVERGREEN_INSTALLATION_STATE_DIR=${tempDir}/evergreen-installation-state SENSOR_AUTHORITY_DIR=${tempDir}/sensor-authority UPLOAD_STAGING_DIR=${tempDir}/upload-staging TIMELAPSE_DIR=${tempDir}/timelapse PI_API_URL='' SMTP_HOST='' SMTP_PORT='' SMTP_USER='' SMTP_PASSWORD='' SMTP_FROM='' KEEPER_AI_ENABLED='0' PUBLIC_DIR=${path.join(__dirname, 'public')} node server.js`,
    url: `${baseURL}/login`,
    reuseExistingServer: false,
    timeout: 30_000
  },
  projects: [{
    name: 'chromium',
    use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 1000 } }
  }]
});
