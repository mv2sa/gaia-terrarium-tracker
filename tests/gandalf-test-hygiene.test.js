'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  check,
  checkSource,
  parseFile,
  extractExemptions
} = require('../scripts/check-test-hygiene');

describe('Test Hygiene Detector (scripts/check-test-hygiene.js)', () => {
  test.each([
    'if (ready) { expect.assertions(1); expect(value).toBe(1); }',
    'for (const item of items) { expect.assertions(1); if (item) expect(item).toBe(1); }',
    'function helper() { expect.assertions(1); } if (ready) expect(value).toBe(1);',
    'if (ready) expect(value).toBe(1); expect.assertions(1);',
    'if (!ready) return; expect.assertions(1); if (ready) expect(value).toBe(1);',
    'expect.assertions(1); function helper() { if (ready) expect(value).toBe(1); }'
  ])('does not infer guaranteed assertion counts from unsafe placement: %s', body => {
    const findings = checkSource(`test("case", () => { ${body} });`, 'tests/count.test.js');
    expect(findings.map(f => f.rule)).toContain('conditional-assertion');
  });

  test('initial unconditional direct positive count protects the same callback', () => {
    expect(checkSource('test("case", () => { expect.assertions(1); if (ready) expect(value).toBe(1); });',
      'tests/count.test.js')).toEqual([]);
  });

  describe('Jest integration fixture timeout policy', () => {
    test('flags an actual HTTP integration-like fixture that inherits the unit default', () => {
      const source = `
        const request = require('supertest');
        const app = require('../server');
        test('real authorization server request', async () => {
          const response = await request(app).get('/api/auth/status');
          expect(response.status).toBe(200);
        });
      `;
      const findings = checkSource(source, 'tests/authorization-server-integration.test.js');
      expect(findings.map(finding => finding.rule)).toEqual(['jest-test-timeout']);
      expect(findings[0].message).toContain('reviewed class budget is 15000ms');
    });

    test('does not classify a pure calculation case solely because its file is named integration', () => {
      const source = `
        test('computes a daily total from deterministic values', () => {
          expect([2, 3].reduce((sum, value) => sum + value, 0)).toBe(5);
        });
      `;
      expect(checkSource(source, 'tests/sensor-report-daily-consistency-integration.test.js')).toEqual([]);
    });

    test('gandalf-cli-fast-smoke-is-bound-to-the-audited-callback-AST', () => {
      const file = path.join(__dirname, 'gandalf-command-integration.test.js');
      const source = fs.readFileSync(file, 'utf8');
      expect(checkSource(source, 'tests/gandalf-command-integration.test.js')
        .some(finding => finding.rule === 'jest-test-timeout')).toBe(false);

      const current = "spawnSync('node', ['scripts/detect-flaky-tests.js', '--help'], { cwd: root, encoding: 'utf8' })";
      const changed = "spawnSync('node', ['scripts/full-workflow.js'], { cwd: root, encoding: 'utf8' })";
      const mutated = source.replace(current, changed);
      expect(mutated).not.toBe(source);
      const findings = checkSource(mutated, 'tests/gandalf-command-integration.test.js');
      expect(findings.some(finding => finding.rule === 'jest-test-timeout' &&
        finding.snippet.includes('detect-flaky-tests handles --help flag'))).toBe(true);
    });

    test('classifies bounded Node and Git subprocess fixtures as integration, not native-engine work', () => {
      const gitProcess = `
        const { spawnSync } = require('child_process');
        test('ordinary Git push executes the isolated hook', () => { spawnSync('/usr/bin/git', ['push']); });
      `;
      const nodeWorker = `
        const { fork } = require('child_process');
        test('runs a Node worker fixture and checks its response', async () => { await fork(process.execPath, ['worker.js']); });
      `;
      const nativeEngine = `
        test('restic backup preserves the native repository contract', async () => { await repo.backup({ inputDir, tag: 'check' }); });
      `;
      expect(checkSource(gitProcess, 'tests/delivery-source-hook-native.test.js')[0].message)
        .toContain('reviewed class budget is 15000ms');
      expect(checkSource(nodeWorker, 'tests/source-push-recovery-native-observation.test.js')[0].message)
        .toContain('reviewed class budget is 15000ms');
      expect(checkSource(nativeEngine, 'tests/backup-engine-restic-native.test.js')[0].message)
        .toContain('reviewed class budget is 300000ms');

      const nativeAndProcess = `
        const { spawnSync } = require('child_process');
        test('native SQL operation with a local process control', async () => {
          await fixture.db.exec('BEGIN');
          spawnSync('/usr/bin/git', ['status']);
        });
      `;
      expect(checkSource(nativeAndProcess, 'tests/delivery-source-hook-native.test.js')[0].message)
        .toContain('reviewed class budget is 300000ms');
    });

    test('recognizes regular, parameterized, skipped, only, and it registrations', () => {
      const source = `
        const request = require('supertest');
        test('regular', async () => { await request(app).get('/'); });
        test.each([1])('parameterized %s', async () => { await request(app).get('/'); });
        test.skip('skipped', async () => { await request(app).get('/'); });
        test.only.each([1])('only parameterized %s', async () => { await request(app).get('/'); });
        it.each([1]).skip('skipped parameterized %s', async () => { await request(app).get('/'); });
        test.each\`value
          one
        \`('tagged template %s', async () => { await request(app).get('/'); });
        it.only('only regular', async () => { await request(app).get('/'); });
      `;
      const findings = checkSource(source, 'tests/http-integration.test.js');
      expect(findings.map(finding => finding.rule)).toEqual(Array(7).fill('jest-test-timeout'));
    });

    test('ignores dynamic modifiers, callback-less skips, and Playwright details callbacks', () => {
      const source = `
        const request = require('supertest');
        const modifier = 'skip';
        test[modifier]('dynamic modifier', async () => { await request(app).get('/'); });
        test.skip(shouldSkip, 'conditional Playwright skip');
        test.skip('callback-less Jest skip');
        test('Playwright details', { tag: '@visual' }, async () => { await request(app).get('/'); });
      `;
      expect(checkSource(source, 'tests/http-integration.test.js')).toEqual([]);
    });

    test('recognizes cold-server and native classes without conflating their reviewed budgets', () => {
      const coldServer = `
        const { spawn } = require('child_process');
        function startServerWithRetry() { return spawn(process.execPath, ['server.js']); }
        function stopServer() { return Promise.resolve(); }
        const request = (port, method) => http.request({ port, method });
        beforeEach(async () => { await startServerWithRetry(); });
        afterEach(async () => { await stopServer(); });
        test('waits for the cold server response', async () => { await request(3000, 'GET'); });
      `;
      const native = `
        const { spawnSync } = require('child_process');
        test('native command control', () => { spawnSync('native-tool', []); });
      `;
      const coldFindings = checkSource(coldServer, 'tests/auth-v2-local-auth-regression.test.js');
      const nativeFinding = checkSource(native, 'tests/native-control.test.js')[0];
      expect(coldFindings).toHaveLength(3);
      expect(coldFindings[0].message).toContain('reviewed class budget is 30000ms');
      expect(nativeFinding.message).toContain('reviewed class budget is 300000ms');
      expect(checkSource(`
        const { spawnSync } = require('child_process');
        test('native command control', () => { spawnSync('native-tool', []); }, 300000);
      `, 'tests/native-control.test.js')).toEqual([]);

      const explicitColdServer = `
        const { spawn } = require('child_process');
        function startServerWithRetry() { return spawn(process.execPath, ['server.js']); }
        function stopServer() { return Promise.resolve(); }
        const request = () => http.request({ port: 3000, method: 'GET' });
        beforeEach(async () => { await startServerWithRetry(); }, 30000);
        afterEach(async () => { await stopServer(); }, 30000);
        test('waits for the cold server response', async () => { await request(); }, 30000);
      `;
      expect(checkSource(explicitColdServer, 'tests/auth-v2-local-auth-regression.test.js')).toEqual([]);
    });

    test('accepts per-case budgets and Jest 30 file-global registration-time budgets', () => {
      const source = `
        const request = require('supertest');
        const operationTimeoutMs = 12000;
        test('explicit override', async () => { await request(app).get('/'); }, operationTimeoutMs);
        test.each([1]).skip('explicit each timeout %s', async () => { await request(app).get('/'); }, 15000);
      `;
      expect(checkSource(source, 'tests/http-integration.test.js')).toEqual([]);

      const fileGlobal = `
        const { spawn } = require('child_process');
        const request = () => http.request({ port: 3000, method: 'GET' });
        const server = spawn(process.execPath, ['server.js']);
        test('registered before suite setter', async () => { await request(); });
        describe('cold server suite', () => {
          jest.setTimeout(30000);
          test('registered after suite setter', async () => { await request(); });
        });
      `;
      expect(checkSource(fileGlobal, 'tests/auth-v2-local-auth-regression.test.js')).toEqual([]);

      const invalidSuite = `
        const request = require('supertest');
        jest.setTimeout(5000);
        test('unit-sized suite override', async () => { await request(app).get('/'); });
      `;
      expect(checkSource(invalidSuite, 'tests/http-integration.test.js').map(finding => finding.rule))
        .toEqual(['jest-test-timeout']);

      const helperSetter = `
        const request = require('supertest');
        function configureTimeout() { jest.setTimeout(30000); }
        configureTimeout();
        test('helper setter is not an inherited budget', async () => { await request(app).get('/'); });
      `;
      expect(checkSource(helperSetter, 'tests/http-integration.test.js').map(finding => finding.rule))
        .toEqual(['jest-test-timeout']);

      const conditionalSetter = `
        const request = require('supertest');
        if (enableSlowCases) jest.setTimeout(30000);
        test('conditional setter is not an inherited budget', async () => { await request(app).get('/'); });
      `;
      expect(checkSource(conditionalSetter, 'tests/http-integration.test.js').map(finding => finding.rule))
        .toEqual(['jest-test-timeout']);

      const dynamicSetter = `
        const request = require('supertest');
        jest.setTimeout(computeTimeout());
        test('dynamic setter is invalid', async () => { await request(app).get('/'); });
      `;
      expect(checkSource(dynamicSetter, 'tests/http-integration.test.js').map(finding => finding.rule))
        .toEqual(['jest-test-timeout']);
    });

    test('flags missing, unit-sized, and non-static budgets but honors a reasoned case exemption', () => {
      const source = `
        const request = require('supertest');
        test('missing', async () => { await request(app).get('/'); });
        test('unit sized', async () => { await request(app).get('/'); }, 5000);
        test('dynamic', async () => { await request(app).get('/'); }, getTimeout());
        // @hygiene-exempt: jest-test-timeout (external harness owns this case timeout)
        test('audited exception', async () => { await request(app).get('/'); }, 0);
      `;
      expect(checkSource(source, 'tests/http-integration.test.js').map(finding => finding.rule))
        .toEqual(Array(3).fill('jest-test-timeout'));
    });
  });

  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-test-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {}
  });

  describe('RED Fixtures (Hazards Detected)', () => {
    test('flags fixed Playwright sleeps (waitForTimeout, sleep, delay, setTimeout promise)', () => {
      const source1 = `
        test('waitForTimeout call', async ({ page }) => {
          await page.waitForTimeout(500);
        });
      `;
      const violations1 = checkSource(source1, 'tests/sleep.test.js');
      expect(violations1).toHaveLength(1);
      expect(violations1[0].rule).toBe('fixed-sleep');

      const source2 = `
        test('custom sleep or delay', async () => {
          await sleep(100);
        });
      `;
      const violations2 = checkSource(source2, 'tests/sleep.test.js');
      expect(violations2).toHaveLength(1);
      expect(violations2[0].rule).toBe('fixed-sleep');

      const source3 = `
        test('promise wrapped setTimeout', async () => {
          await new Promise(resolve => setTimeout(resolve, 200));
        });
      `;
      const violations3 = checkSource(source3, 'tests/sleep.test.js');
      expect(violations3).toHaveLength(1);
      expect(violations3[0].rule).toBe('fixed-sleep');
    });

    test('flags browser-install skip masking (test.skip on uninstalled browser)', () => {
      const source1 = `
        test.skip(!fs.existsSync(chromium.executablePath()), 'Chromium is not installed');
      `;
      const violations1 = checkSource(source1, 'tests/browser.spec.js');
      expect(violations1.some(v => v.rule === 'browser-install-skip')).toBe(true);

      const source2 = `
        if (!fs.existsSync(chromium.executablePath())) {
          test.skip();
        }
      `;
      const violations2 = checkSource(source2, 'tests/browser.spec.js');
      expect(violations2.some(v => v.rule === 'browser-install-skip')).toBe(true);
    });

    test('flags obvious conditional assertion hazards without assertions count or alternate branch', () => {
      const source1 = `
        test('unasserted branch', () => {
          if (condition) {
            expect(foo).toBe(true);
          }
        });
      `;
      const violations1 = checkSource(source1, 'tests/cond.test.js');
      expect(violations1).toHaveLength(1);
      expect(violations1[0].rule).toBe('conditional-assertion');

      const source2 = `
        test('short circuit assertion', () => {
          shouldCheck && expect(bar).toBe(10);
        });
      `;
      const violations2 = checkSource(source2, 'tests/cond.test.js');
      expect(violations2).toHaveLength(1);
      expect(violations2[0].rule).toBe('conditional-assertion');

      const source3 = `
        test('assertion only in else branch', () => {
          if (condition) {
            doNothing();
          } else {
            expect(bar).toBe(20);
          }
        });
      `;
      const violations3 = checkSource(source3, 'tests/cond.test.js');
      expect(violations3).toHaveLength(1);
      expect(violations3[0].rule).toBe('conditional-assertion');
    });

    test('blanket expect.hasAssertions() does NOT excuse conditional assertion hazard', () => {
      const source = `
        test('blanket hasAssertions does not guarantee conditional one ran', () => {
          expect.hasAssertions();
          expect(unrelated).toBe(true);
          if (condition) {
            expect(foo).toBe(true);
          }
        });
      `;
      const violations = checkSource(source, 'tests/cond.test.js');
      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe('conditional-assertion');
    });

    test('emits parse-error violation on syntax error instead of silent clean', () => {
      const badSyntax = `
        test('broken syntax', () => {
          if (condition {
            expect(1).toBe(1);
          }
        });
      `;
      const violations = checkSource(badSyntax, 'tests/bad.test.js');
      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe('parse-error');
      expect(violations[0].message).toContain('Failed to parse file');
    });
  });

  describe('GREEN Fixtures (Clean and Legitimate Cases)', () => {
    test('preserves legitimate optional branch tests using exact expect.assertions(N)', () => {
      const source = `
        test('legitimate branch with expect.assertions', () => {
          expect.assertions(1);
          if (condition) {
            expect(foo).toBe(true);
          }
        });
      `;
      const violations = checkSource(source, 'tests/valid.test.js');
      expect(violations).toHaveLength(0);
    });

    test('preserves tests where both if and else branches contain assertions', () => {
      const source = `
        test('both branches assert', () => {
          if (condition) {
            expect(foo).toBe(1);
          } else {
            expect(bar).toBe(2);
          }
        });
      `;
      const violations = checkSource(source, 'tests/both.test.js');
      expect(violations).toHaveLength(0);
    });

    test('honors explicit line/rule-specific exemptions with non-empty reason', () => {
      const source = `
        test('exempted sleep and condition with reasons', async ({ page }) => {
          // @hygiene-exempt: fixed-sleep (verified third party frame render lag)
          await page.waitForTimeout(500);

          // @hygiene-exempt: conditional-assertion (branch coverage asserted in unit suite)
          if (condition) {
            expect(foo).toBe(true);
          }

          // @hygiene-exempt: browser-install-skip - explicit environment probe fixture
          test.skip(!fs.existsSync(chromium.executablePath()), 'Chromium is not installed');
        });
      `;
      const violations = checkSource(source, 'tests/exempted.test.js');
      expect(violations).toHaveLength(0);
    });

    test('rejects whole-file wildcard and blanket reasonless exemptions', () => {
      const source = `
        // @hygiene-exempt: all
        test('blanket all comment does not exempt', async ({ page }) => {
          await page.waitForTimeout(500);
        });

        // @hygiene-exempt: fixed-sleep
        test('missing reason does not exempt', async ({ page }) => {
          await page.waitForTimeout(500);
        });
      `;
      const violations = checkSource(source, 'tests/blanket.test.js');
      expect(violations.length).toBeGreaterThanOrEqual(2);
    });

    test('accepts screenshot policy with configuration defaults (no mandatory options spelled)', () => {
      const source = `
        test('screenshot defaults', async ({ page }) => {
          await page.screenshot();
          await page.screenshot({ fullPage: true });
          await expect(page).toHaveScreenshot();
          await expect(page).toHaveScreenshot({ maxDiffPixelRatio: 0.05 });
        });
      `;
      const violations = checkSource(source, 'tests/screenshot.spec.js');
      expect(violations).toHaveLength(0);
    });

    test('ignores non-test conditional branches and helper utilities', () => {
      const source = `
        function helper(a) {
          if (a > 0) return a * 2;
          return 0;
        }

        test('uses helper', () => {
          const res = helper(5);
          expect(res).toBe(10);
        });
      `;
      const violations = checkSource(source, 'tests/helper.test.js');
      expect(violations).toHaveLength(0);
    });
  });

  describe('Integration and Path Safety', () => {
    test('check() scans files on disk and returns structured result', () => {
      const testFile = path.join(tempDir, 'sample.test.js');
      fs.writeFileSync(testFile, 'test("clean", () => { expect(1).toBe(1); });');

      const res = check({ root: tempDir, files: [testFile] });
      expect(res.ok).toBe(true);
      expect(res.violations).toHaveLength(0);
      expect(res.scannedFiles).toEqual(['sample.test.js']);
    });

    test('check() throws error when explicit test file does not exist', () => {
      expect(() => {
        check({ root: tempDir, files: ['missing.test.js'] });
      }).toThrow('FILE_NOT_FOUND');
    });

    test('check() rejects file paths escaping the root directory', () => {
      expect(() => {
        check({ root: tempDir, files: ['../escaped.test.js'] });
      }).toThrow();
    });
  });
});
