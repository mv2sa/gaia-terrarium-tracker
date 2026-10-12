const fs = require('fs');
const path = require('path');
const { defineConfig, devices } = require('@playwright/test');

const PORT = Number(process.env.UI_REVIEW_TEST_PORT) || 3306;
const baseURL = `http://127.0.0.1:${PORT}`;
const requestedRunId = String(process.env.UI_REVIEW_RUN_ID || '');
const listOnly = process.argv.includes('--list');
const runId = /^[a-zA-Z0-9-]{1,80}$/.test(requestedRunId)
  ? requestedRunId
  : listOnly ? `list-${process.pid}` : '';
if (!runId) {
  throw new Error('UI_REVIEW_RUN_ID is missing or invalid. Run through npm run test:ui:review for isolated port/workspace registration.');
}
const tempRoot = path.join(__dirname, 'tests', '.tmp', 'ui-review-runs', runId);
const notesDir = path.join(tempRoot, 'workspace', 'notes');
const demoNotesDir = path.join(tempRoot, 'workspace', 'demo-notes');
const timelapseDir = path.join(tempRoot, 'workspace', 'timelapse');
const setupToken = 'ui-review-synthetic-setup-token';

fs.rmSync(tempRoot, { recursive: true, force: true });
fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(notesDir, 'setup-token.txt'), `${setupToken}\n`, { encoding: 'utf8', mode: 0o600 });
process.env.UI_REVIEW_SETUP_TOKEN = setupToken;
process.env.UI_REVIEW_RUN_ROOT = tempRoot;

const inheritedEnv = Object.fromEntries(
  Object.entries(process.env).filter(([, value]) => value !== undefined)
);

module.exports = defineConfig({
  testDir: './tests/arcadia-browser',
  testMatch: 'ui-review.spec.js',
  outputDir: path.join(__dirname, 'test-results', 'ui-review', runId),
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  reporter: 'line',
  use: {
    baseURL,
    locale: 'en-US',
    timezoneId: 'America/Los_Angeles',
    trace: 'off',
    screenshot: 'off',
    video: 'off'
  },
  projects: [{
    name: 'chromium',
    use: { ...devices['Desktop Chrome'] }
  }],
  webServer: {
    command: 'node server.js',
    cwd: __dirname,
    url: `${baseURL}/login`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      ...inheritedEnv,
      PORT: String(PORT),
      TZ: 'America/Los_Angeles',
      LOCAL_AUTH_ENABLED: '1',
      LOCAL_AUTH_COOKIE_SECURE: '0',
      AUTH_V2_ENABLED: '1',
      NOTES_DIR: notesDir,
      DEMO_NOTES_DIR: demoNotesDir,
      TIMELAPSE_DIR: timelapseDir,
      PUBLIC_DIR: path.join(__dirname, 'public'),
      UI_REVIEW_SETUP_TOKEN: setupToken
    }
  }
});
