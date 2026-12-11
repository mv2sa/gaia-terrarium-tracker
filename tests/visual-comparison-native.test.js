'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..');
const playwrightBin = path.join(repoRoot, 'node_modules', '.bin', 'playwright');
const reporterPath = path.join(repoRoot, 'tests', 'visual-comparison-reporter.js');

function createIsolatedFixture(commandId, extraConfig = '') {
  const runId = crypto.randomBytes(6).toString('hex');
  const fixtureDir = path.join(repoRoot, '.local-ci-tmp', `native-fixture-${runId}`);
  fs.mkdirSync(fixtureDir, { recursive: true, mode: 0o700 });

  const configPath = path.join(fixtureDir, 'playwright.config.js');
  const configContent = `
const path = require('path');
module.exports = {
  testDir: __dirname,
  timeout: 10000,
  workers: 1,
  outputDir: path.join(__dirname, 'test-results'),
  reporter: [
    ['list'],
    [${JSON.stringify(reporterPath)}, { commandId: ${JSON.stringify(commandId)} }]
  ],
  projects: [{ name: 'chromium' }],
  ${extraConfig}
};
`;
  fs.writeFileSync(configPath, configContent);

  return {
    fixtureDir,
    configPath,
    createSpec(relPath, content) {
      const fullPath = path.join(fixtureDir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(fullPath, content);
      return fullPath;
    },
    cleanup() {
      fs.rmSync(fixtureDir, { recursive: true });
    }
  };
}

function runPlaywrightIsolated(fixtureDir, configPath, args = []) {
  const allowlistEnv = {
    PATH: process.env.PATH || '',
    TMPDIR: fixtureDir,
    NODE_PATH: path.join(repoRoot, 'node_modules'),
    VISUAL_INVENTORY_QUIET: '0'
  };

  return spawnSync(
    playwrightBin,
    ['test', `--config=${configPath}`, `--output=${path.join(fixtureDir, 'test-results')}`, ...args],
    {
      cwd: fixtureDir, // execution CWD is the fixture, NOT the repoRoot!
      encoding: 'utf8',
      env: allowlistEnv,
      timeout: 25000
    }
  );
}

describe('Playwright CLI native runtime evidence and parent isolation (visual-comparison-native.test.js)', () => {
  jest.setTimeout(35000);

  test.each(['test-visual', 'test-settings-visual'])('%s treats the default all-tests grep as full inventory', commandId => {
    const fixture = createIsolatedFixture(commandId);
    try {
      fixture.createSpec('default-grep.spec.js', `const {test}=require('@playwright/test'); test('default grep',async()=>{});`);
      const result = runPlaywrightIsolated(fixture.fixtureDir, fixture.configPath);
      expect(result.status).toBe(1);
      const report = JSON.parse(fs.readFileSync(path.join(fixture.fixtureDir, '.local-ci-tmp/visual-comparisons', `${commandId}.json`), 'utf8'));
      expect(report.role).toBe('visual-full');
      expect(report.summary.registeredCases).toBe(commandId === 'test-visual' ? 33 : 13);
      expect(report.ok).toBe(false);
    } finally { fixture.cleanup(); }
  });

  const parentReportDir = path.join(repoRoot, '.local-ci-tmp', 'visual-comparisons');
  const parentCanaryPath = path.join(parentReportDir, `canary-parent-${crypto.randomBytes(8).toString('hex')}.json`);
  let parentCanaryInitialStat;
  const parentCanaryContent = JSON.stringify({ authority: false, version: 1, sentinel: 'CANARY_PARENT_MUST_SURVIVE' });

  beforeAll(() => {
    if (!fs.existsSync(parentReportDir)) {
      fs.mkdirSync(parentReportDir, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(parentCanaryPath, parentCanaryContent, { mode: 0o600, flag: 'wx' });
    parentCanaryInitialStat = fs.statSync(parentCanaryPath);
  });

  afterAll(() => {
    fs.unlinkSync(parentCanaryPath);
  });

  test('parent canary report survives untouched across isolated child fixture runs', () => {
    const fixture = createIsolatedFixture('test-arcadia-visual');
    try {
      fixture.createSpec(
        'tests/arcadia-browser/arcadia-visual.spec.js',
        `
        const { test, expect } = require('@playwright/test');
        test('dummy browser run', async () => {
          expect(1).toBe(1);
        });
        `
      );

      const res = runPlaywrightIsolated(fixture.fixtureDir, fixture.configPath, ['--grep-invert', '@visual']);
      expect(res.status).toBe(0);

      // Verify child wrote to FIXTURE .local-ci-tmp, NOT repoRoot
      const childReportPath = path.join(fixture.fixtureDir, '.local-ci-tmp', 'visual-comparisons', 'test-arcadia-visual.json');
      expect(fs.existsSync(childReportPath)).toBe(true);

      // Verify parent canary in repoRoot was completely preserved
      expect(fs.existsSync(parentCanaryPath)).toBe(true);
      const postStat = fs.statSync(parentCanaryPath);
      expect(postStat.ino).toBe(parentCanaryInitialStat.ino);
      expect(postStat.mode).toBe(parentCanaryInitialStat.mode);
      expect(fs.readFileSync(parentCanaryPath, 'utf8')).toBe(parentCanaryContent);
    } finally {
      fixture.cleanup();
    }
  });

  test('full canonical visual command with missing cases exits with code 1', () => {
    const fixture = createIsolatedFixture('test-arcadia-visual');
    try {
      fixture.createSpec(
        'tests/arcadia-browser/arcadia-visual.spec.js',
        `
        const { test } = require('@playwright/test');
        test('arcadia visual test @visual', async () => {});
        `
      );

      const result = runPlaywrightIsolated(fixture.fixtureDir, fixture.configPath, ['--grep', '@visual']);
      expect(result.status).toBe(1);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain('Inventory validation failed');
      expect(output).toContain('missing: 1');
    } finally {
      fixture.cleanup();
    }
  });

  test('canonical browser role (--grep-invert @visual) with zero comparisons exits 0', () => {
    const fixture = createIsolatedFixture('test-arcadia-visual');
    try {
      fixture.createSpec(
        'tests/arcadia-browser/arcadia-visual.spec.js',
        `
        const { test, expect } = require('@playwright/test');
        test('arcadia browser functional test', async () => {
          expect(2 + 2).toBe(4);
        });
        `
      );

      const result = runPlaywrightIsolated(fixture.fixtureDir, fixture.configPath, ['--grep-invert', '@visual']);
      expect(result.status).toBe(0);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain("Role 'browser': 0 visual comparisons executed (required: 0)");
    } finally {
      fixture.cleanup();
    }
  });

  test('canonical browser role with comparison violation exits 1', () => {
    const fixture = createIsolatedFixture('test-arcadia-visual');
    try {
      fixture.createSpec(
        'tests/arcadia-browser/arcadia-visual.spec.js',
        `
        const { test } = require('@playwright/test');
        test('arcadia browser comparison leak', async ({}, testInfo) => {
          testInfo.annotations.push({
            type: 'visual-comparison',
            description: JSON.stringify({
              version: 1,
              caseId: 'visual:arcadia-browser:dashboard',
              snapshotName: 'dashboard.png',
              project: 'chromium',
              testId: '0123456789abcdef',
              status: 'passed',
              soft: false
            })
          });
        });
        `
      );

      const result = runPlaywrightIsolated(fixture.fixtureDir, fixture.configPath, ['--grep-invert', '@visual']);
      expect(result.status).toBe(1);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain("Role 'browser': 1 visual comparisons executed (required: 0)");
      expect(output).toContain('Inventory validation failed');
    } finally {
      fixture.cleanup();
    }
  });

  test('malformed annotation payload exits 1', () => {
    const fixture = createIsolatedFixture('test-arcadia-visual');
    try {
      fixture.createSpec(
        'tests/arcadia-browser/arcadia-visual.spec.js',
        `
        const { test } = require('@playwright/test');
        test('arcadia test malformed @visual', async ({}, testInfo) => {
          testInfo.annotations.push({
            type: 'visual-comparison',
            description: '{ invalid json'
          });
        });
        `
      );

      const result = runPlaywrightIsolated(fixture.fixtureDir, fixture.configPath, ['--grep', '@visual']);
      expect(result.status).toBe(1);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain('malformed: 1');
    } finally {
      fixture.cleanup();
    }
  });

  test('failed native assertion with complete comparison results in report ok: false and passed: false', () => {
    const fixture = createIsolatedFixture('test-arcadia-visual');
    try {
      fixture.createSpec(
        'tests/arcadia-browser/arcadia-visual.spec.js',
        `
        const { test, expect } = require('@playwright/test');
        test('arcadia visual test with other assertion failure @visual', async ({}, testInfo) => {
          testInfo.annotations.push({
            type: 'visual-comparison',
            description: JSON.stringify({
              version: 1,
              caseId: 'visual:arcadia-browser:dashboard',
              snapshotName: 'dashboard.png',
              project: 'chromium',
              testId: '0123456789abcdef',
              status: 'passed',
              soft: false
            })
          });
          // Non-comparison assertion failure
          expect(true).toBe(false);
        });
        `
      );

      const result = runPlaywrightIsolated(fixture.fixtureDir, fixture.configPath, ['--grep', '@visual']);
      expect(result.status).toBe(1);

      const reportFile = path.join(fixture.fixtureDir, '.local-ci-tmp', 'visual-comparisons', 'test-arcadia-visual.json');
      expect(fs.existsSync(reportFile)).toBe(true);
      const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));

      // Persisted payload ok and summary passed must reflect the test failure!
      expect(report.ok).toBe(false);
      expect(report.summary.passed).toBe(false);
      expect(report.summary.completeInventory).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  test('positional directory selector is recognized as diagnostic partial and exits 0', () => {
    const fixture = createIsolatedFixture('test-visual');
    try {
      const specRelPath = 'tests/visual/backup-selective.spec.js';
      fixture.createSpec(
        specRelPath,
        `
        const { test } = require('@playwright/test');
        test('backup selective single case', async ({}, testInfo) => {
          testInfo.annotations.push({
            type: 'visual-comparison',
            description: JSON.stringify({
              version: 1,
              caseId: 'visual:backup-selective:card',
              snapshotName: 'card.png',
              project: 'chromium',
              testId: '0123456789abcdef',
              status: 'passed',
              soft: false
            })
          });
        });
        `
      );

      // Pass positional directory selector 'tests/visual'
      const result = runPlaywrightIsolated(fixture.fixtureDir, fixture.configPath, ['tests/visual']);
      expect(result.status).toBe(0);

      const reportFile = path.join(fixture.fixtureDir, '.local-ci-tmp', 'visual-comparisons', 'test-visual.json');
      expect(fs.existsSync(reportFile)).toBe(true);
      const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
      expect(report.role).toBe('visual-diagnostic');
      expect(report.completeInventory).toBe(false);
      expect(report.summary.passed).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  test('non-canonical grep pattern is treated as diagnostic partial', () => {
    const fixture = createIsolatedFixture('test-arcadia-visual');
    try {
      fixture.createSpec(
        'tests/arcadia-browser/arcadia-visual.spec.js',
        `
        const { test } = require('@playwright/test');
        test('arcadia non-canonical grep test @visual', async () => {});
        `
      );

      // Loose grep: @visual|other is NOT the canonical strict @visual
      const result = runPlaywrightIsolated(fixture.fixtureDir, fixture.configPath, ['--grep', '@visual|other']);
      expect(result.status).toBe(0);

      const reportFile = path.join(fixture.fixtureDir, '.local-ci-tmp', 'visual-comparisons', 'test-arcadia-visual.json');
      expect(fs.existsSync(reportFile)).toBe(true);
      const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
      expect(report.role).toBe('visual-diagnostic');
      expect(report.completeInventory).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  test('privacy canary: secret token does not leak into persisted report or output', () => {
    const fixture = createIsolatedFixture('test-visual');
    const RAW_SECRET = 'SECRET_TOKEN_SENTINEL_ABCD1234';

    try {
      fixture.createSpec(
        'tests/visual/backup-selective.spec.js',
        `
        const { test } = require('@playwright/test');
        test('test with private token ${RAW_SECRET}', async ({}, testInfo) => {
          testInfo.annotations.push({
            type: 'visual-comparison',
            description: JSON.stringify({
              version: 1,
              caseId: 'visual:backup-selective:card',
              snapshotName: 'card.png',
              project: 'chromium',
              testId: '0123456789abcdef',
              status: 'passed',
              soft: false
            })
          });
        });
        `
      );

      const result = runPlaywrightIsolated(fixture.fixtureDir, fixture.configPath, ['tests/visual']);
      expect(result.status).toBe(0);

      const reportFile = path.join(fixture.fixtureDir, '.local-ci-tmp', 'visual-comparisons', 'test-visual.json');
      expect(fs.existsSync(reportFile)).toBe(true);
      const reportContent = fs.readFileSync(reportFile, 'utf8');
      expect(reportContent).not.toContain(RAW_SECRET);
    } finally {
      fixture.cleanup();
    }
  });
});
