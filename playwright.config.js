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
  use: {
    baseURL,
    trace: 'retain-on-failure'
  },
  webServer: {
    command: `rm -rf ${visualTempDir}/notes && mkdir -p ${visualTempDir}/notes && printf 'oracle-layout-token\\n' > ${visualTempDir}/notes/setup-token.txt && PORT=${PORT} LOCAL_AUTH_STYLEGUIDE_BYPASS=1 NOTES_DIR=${visualTempDir}/notes TIMELAPSE_DIR=${visualTempDir}/timelapse PUBLIC_DIR=${path.join(__dirname, 'public')} node server.js`,
    url: `${baseURL}/style-guide`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] }
    }
  ]
});
