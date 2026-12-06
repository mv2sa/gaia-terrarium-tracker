const path = require('path');
const { defineConfig, devices } = require('@playwright/test');

const PORT = process.env.VISUAL_TEST_PORT || 3303;
const baseURL = `http://127.0.0.1:${PORT}`;
const visualTempDir = path.join(__dirname, 'tests', 'visual', '.tmp');

module.exports = defineConfig({
  testDir: './tests/visual',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: [
    ['list'],
    [path.join(__dirname, 'tests', 'visual-comparison-reporter.js'), { commandId: 'test-visual' }]
  ],
  expect: {
    toHaveScreenshot: {
      maxDiffPixelRatio: 0.005
    }
  },
  use: {
    baseURL,
    trace: 'retain-on-failure'
  },
  webServer: {
    command: `node -e "const fs=require('fs');fs.rmSync('${visualTempDir}',{recursive:true,force:true});fs.mkdirSync('${visualTempDir}/notes',{recursive:true,mode:0o700});fs.writeFileSync('${visualTempDir}/notes/setup-token.txt','oracle-layout-token\\n',{encoding:'utf8',mode:0o600});" && BIND_HOST=127.0.0.1 PORT=${PORT} LOCAL_AUTH_STYLEGUIDE_BYPASS=1 NOTES_DIR=${visualTempDir}/notes DEMO_NOTES_DIR=${visualTempDir}/demo-notes RESIDENT_PROFILE_AUTHORITY_DIR=${visualTempDir}/resident-profile-authority EVERGREEN_INSTALLATION_STATE_DIR=${visualTempDir}/evergreen-installation-state SENSOR_AUTHORITY_DIR=${visualTempDir}/sensor-authority UPLOAD_STAGING_DIR=${visualTempDir}/upload-staging TIMELAPSE_DIR=${visualTempDir}/timelapse PI_API_URL='' SMTP_HOST='' SMTP_PORT='' SMTP_USER='' SMTP_PASSWORD='' SMTP_FROM='' KEEPER_AI_ENABLED='0' PUBLIC_DIR=${path.join(__dirname, 'public')} node server.js`,
    url: `${baseURL}/style-guide`,
    reuseExistingServer: false,
    timeout: 30_000
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] }
    }
  ]
});
