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
