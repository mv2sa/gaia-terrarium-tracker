const path = require('path');
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './tests/smoke',
  testMatch: '**/settings-followup.spec.js',
  timeout: 45_000,
  fullyParallel: false,
  workers: 1,
  reporter: [
    ['list'],
    [path.join(__dirname, 'tests', 'visual-comparison-reporter.js'), { commandId: 'test-settings-visual' }]
  ],
  expect: {
    toHaveScreenshot: {
      maxDiffPixelRatio: 0.02
    }
  },
  use: {
    trace: 'retain-on-failure',
    launchOptions: {
      args: ['--disable-dev-shm-usage', '--disable-gpu']
    }
  }
});
