'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const {
  loadRegistry,
  getVisualComparisonInventory,
  scanVisualComparisonAST,
  validateVisualInventoryAST,
  validateBrowserStageExclusion,
  validateComparisonExecutions
} = require('../scripts/local-ci/visual-comparison-inventory');
const VisualComparisonReporter = require('./visual-comparison-reporter');

const repoRoot = path.resolve(__dirname, '..');

describe('Imported comparison source graphs', () => {
  let root;
  const registry = [{ caseId: 'case-a', specFile: 'tests/visual/a.spec.js', commandId: 'test-visual', surface: 'style-guide' }];
  function write(relative, content) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content, { mode: 0o600 });
  }
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'visual-source-graph-')));
    write('tests/visual/a.spec.js', "const {capture}=require('../support/capture'); capture(page);\n");
    write('tests/support/capture.js', "exports.capture=page=>expectVisualComparison(page,'case-a','a.png');\n");
  });
  afterEach(() => fs.rmSync(root, { recursive: true }));

  test('accepts a declared comparison moved into an imported helper', () => {
    const result = validateVisualInventoryAST(root, { registry });
    expect(result.ok).toBe(true);
    expect(result.declaredCaseIds).toEqual(['case-a']);
    expect(result.scannedCalls).toEqual(expect.arrayContaining([expect.objectContaining({ sourceFile: 'tests/support/capture.js', caseId: 'case-a' })]));
  });

  test('permits a generic imported helper without counting its implementation calls as cases', () => {
    write('tests/visual/a.spec.js', "import {capture} from '../support/capture.js'; capture(page,'case-a','a.png');\n");
    write('tests/support/capture.js', 'export const capture=(page,id,name)=>expectVisualComparison(page,id,name);\n');
    const result = validateVisualInventoryAST(root, { registry });
    expect(result.ok).toBe(true);
    expect(result.declaredCaseIds).toEqual(['case-a']);
  });

  test('finds computed raw comparison bypasses in newly added active specs', () => {
    write('tests/visual/new.spec.js', "expect(page)['toHaveScreenshot']('new.png');\n");
    const result = validateVisualInventoryAST(root, { registry });
    expect(result.ok).toBe(false);
    expect(result.errors).toContain('Raw screenshot comparison in source graph for tests/visual/new.spec.js');
  });

  test('finds a browser comparison hidden in an imported helper', () => {
    write('tests/smoke/browser.spec.js', "require('../support/raw');\n");
    write('tests/support/raw.js', "exports.capture=page=>expect(page).toHaveScreenshot('raw.png');\n");
    const result = validateBrowserStageExclusion(root, { registry });
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([expect.objectContaining({ specFile: 'tests/smoke/browser.spec.js', rawCount: 1 })]);
  });

  test('refuses source imports that escape the candidate root', () => {
    write('tests/visual/a.spec.js', "require('../../../outside.js');\n");
    expect(validateVisualInventoryAST(root, { registry }).ok).toBe(false);
  });

  test('refuses symlinked helper imports without following them', () => {
    fs.unlinkSync(path.join(root, 'tests/support/capture.js'));
    fs.symlinkSync(path.join(repoRoot, 'tests/visual-comparison-helper.js'), path.join(root, 'tests/support/capture.js'));
    expect(validateVisualInventoryAST(root, { registry }).ok).toBe(false);
  });
});

describe('Visual comparison inventory and declared registry contracts', () => {
  const registry = loadRegistry();
  const inventory = getVisualComparisonInventory({ registry });

  test('canonical registry contains exactly 54 declared visual comparison cases', () => {
    expect(registry).toHaveLength(54);
    expect(inventory.totalCases).toBe(54);

    const ids = registry.map(c => c.caseId);
    const uniqueIds = new Set(ids);
    expect(uniqueIds.size).toBe(54);
    expect(registry).toContainEqual({
      caseId: 'visual:style-guide:keeper-care',
      specFile: 'tests/visual/keeper-ai-care-profiles.spec.js',
      commandId: 'test-visual',
      surface: 'style-guide'
    });
    expect(registry).toContainEqual({
      caseId: 'visual:style-guide:backup-health',
      specFile: 'tests/visual/backup-health.spec.js',
      commandId: 'test-visual',
      surface: 'style-guide'
    });
    expect(registry.filter(entry => entry.specFile === 'tests/visual/keeper-ai-care-profiles.spec.js'))
      .toEqual([expect.objectContaining({ caseId: 'visual:style-guide:keeper-care' })]);
  });

  test('inventory surface breakdown matches policy: 33 style-guide and 21 application', () => {
    expect(inventory.bySurface['style-guide']).toHaveLength(33);
    expect(inventory.bySurface['application']).toHaveLength(21);
  });

  test('C09 destination comparison is registered once to its style-guide spec', () => {
    expect(registry).toContainEqual({ caseId: 'visual:style-guide:backup-destinations',
      specFile: 'tests/visual/backup-destinations.spec.js', commandId: 'test-visual', surface: 'style-guide' });
    expect(registry.filter(entry => entry.specFile === 'tests/visual/backup-destinations.spec.js'))
      .toEqual([{ caseId: 'visual:style-guide:backup-destinations',
        specFile: 'tests/visual/backup-destinations.spec.js', commandId: 'test-visual', surface: 'style-guide' }]);
  });

  test('inventory command breakdown matches visual command manifest ownership', () => {
    // 4 visual command IDs
    expect(inventory.byCommand['test-visual']).toHaveLength(34);
    expect(inventory.byCommand['test-arcadia-visual']).toHaveLength(1);
    expect(inventory.byCommand['test-evergreen-visual']).toHaveLength(6);
    expect(inventory.byCommand['test-settings-visual']).toHaveLength(13);

    // Sum equals 54
    const sum =
      inventory.byCommand['test-visual'].length +
      inventory.byCommand['test-arcadia-visual'].length +
      inventory.byCommand['test-evergreen-visual'].length +
      inventory.byCommand['test-settings-visual'].length;
    expect(sum).toBe(54);
  });

  test('browser stage commands contain zero visual comparison registrations', () => {
    const browserExclusion = validateBrowserStageExclusion(repoRoot, { registry });
    expect(browserExclusion.ok).toBe(true);
    expect(browserExclusion.activeBrowserSmokeCount).toBe(58);
    expect(browserExclusion.violations).toEqual([]);
  });
});

describe('Synthetic reporter and parser test suite', () => {
  function execution(caseId, snapshotName, identity = caseId) {
    return { version: 1, caseId, snapshotName, project: 'chromium',
      testId: crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16), status: 'passed', soft: false };
  }
  beforeEach(() => jest.spyOn(VisualComparisonReporter.prototype, '_writeReportFile').mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());
  test('classifies positional and explicit scoped flags without weakening canonical runs', () => {
    const originalArgv = process.argv;
    try {
      for (const args of [
        ['tests/visual/style-guide.spec.js'], ['--last-failed'], ['--only-changed'],
        ['--only-changed=master'], ['--test-list=selected.txt'], ['--test-list', 'selected.txt'],
        ['--only-changed', 'tests/visual/style-guide.spec.js']
      ]) {
        process.argv = ['node', 'playwright', 'test', '--config=playwright.config.js', ...args];
        const reporter = new VisualComparisonReporter({ commandId: 'test-visual' });
        reporter.onBegin({}, {});
        expect(reporter).toMatchObject({ mode: 'partial', role: 'visual-diagnostic', requireComplete: false });
      }
      process.argv = ['node', 'playwright', 'test', '--config=playwright.config.js', '--workers=1',
        '--max-failures', '2', '--global-timeout', '30000', '--trace', 'off', '--tsconfig', 'tsconfig.json'];
      const reporter = new VisualComparisonReporter({ commandId: 'test-visual' });
      reporter.onBegin({}, {});
      expect(reporter).toMatchObject({ mode: 'visual', role: 'visual-full', requireComplete: true });
      process.argv = ['node', 'playwright', 'test', '--config=playwright.config.js', '--grep', '@visual'];
      const arcadia = new VisualComparisonReporter({ commandId: 'test-arcadia-visual' });
      arcadia.onBegin({}, {});
      expect(arcadia).toMatchObject({ mode: 'visual', role: 'visual-full', requireComplete: true });
    } finally { process.argv = originalArgv; }
  });

  test('logs registry case IDs for failed comparisons and missing canonical cases without titles', () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    const reporter = new VisualComparisonReporter({ commandId: 'test-arcadia-visual' });
    const caseId = 'visual:arcadia-browser:dashboard';
    const record = { ...execution(caseId, 'dashboard.png'), status: 'failed' };
    reporter.onTestEnd({
      title: 'SECRET_TOKEN_SENTINEL',
      location: { file: path.join(repoRoot, 'tests/arcadia-browser/arcadia-visual.spec.js') },
      parent: { project: () => ({ name: 'chromium' }) }
    }, { status: 'failed', annotations: [{ type: 'visual-comparison', description: JSON.stringify(record) }] });
    reporter.onEnd({ status: 'failed' });
    expect(errors.mock.calls.flat().join(' ')).toContain(`failedCaseIds: [${caseId}]`);
    expect(errors.mock.calls.flat().join(' ')).not.toContain('SECRET_TOKEN_SENTINEL');
    const missing = new VisualComparisonReporter({ commandId: 'test-arcadia-visual' });
    missing.onEnd({ status: 'passed' });
    expect(errors.mock.calls.flat().join(' ')).toContain(`missingCaseIds: [${caseId}]`);
  });
  describe('1. Moving comparisons into helper (AST detection & bypass rejection)', () => {
    test('detects expectVisualComparison and flags raw toHaveScreenshot bypasses', () => {
      const codeWithBypass = `
        async function run(page) {
          await expect(page).toHaveScreenshot('raw.png');
        }
      `;
      const scanBypass = scanVisualComparisonAST(codeWithBypass);
      expect(scanBypass.hasRawBypass).toBe(true);
      expect(scanBypass.rawBypasses).toHaveLength(1);
      expect(scanBypass.rawBypasses[0].line).toBe(3);

      const codeWithHelper = `
        async function run(page) {
          await expectVisualComparison(page, 'visual:example:case', 'approved.png');
        }
      `;
      const scanHelper = scanVisualComparisonAST(codeWithHelper);
      expect(scanHelper.hasRawBypass).toBe(false);
      expect(scanHelper.helperCalls).toHaveLength(1);
      expect(scanHelper.helperCalls[0].caseId).toBe('visual:example:case');
      expect(scanHelper.helperCalls[0].soft).toBe(false);
    });

    test('supports expectVisualComparison.soft calls', () => {
      const codeWithSoft = `
        async function run(page) {
          await expectVisualComparison.soft(page, 'visual:example:soft-case', 'approved.png');
        }
      `;
      const scan = scanVisualComparisonAST(codeWithSoft);
      expect(scan.hasRawBypass).toBe(false);
      expect(scan.helperCalls).toHaveLength(1);
      expect(scan.helperCalls[0].caseId).toBe('visual:example:soft-case');
      expect(scan.helperCalls[0].soft).toBe(true);
    });
  });

  describe('2. One helper multiple variants (parameterized executions)', () => {
    test('tracks multiple execution identities for one caseId across viewports and states', () => {
      const caseId = 'visual:backup-selective:card';
      const syntheticRegistry = [{ caseId, specFile: 'tests/visual/backup-selective.spec.js', commandId: 'test-visual', surface: 'style-guide' }];

      const executions = [];
      const viewports = ['desktop', '390', '320'];
      const states = ['normal', 'error', 'empty', 'limit'];

      for (const vp of viewports) {
        for (const st of states) {
          executions.push(execution(caseId, `backup-selective-${st}-${vp}.png`, `selective backup at ${vp}`));
        }
      }

      // 3 viewports * 4 states = 12 distinct executions for 1 single registered case ID
      expect(executions).toHaveLength(12);

      const result = validateComparisonExecutions({
        commandId: 'test-visual',
        executions,
        registry: syntheticRegistry
      });

      expect(result.ok).toBe(true);
      expect(result.duplicates).toHaveLength(0);
      expect(result.missing).toHaveLength(0);
      expect(result.unknownCount).toBe(0);
      expect(result.summary.registeredCases).toBe(1);
      expect(result.summary.executedCases).toBe(1);
      expect(result.summary.totalExecutions).toBe(12);
    });
  });

  describe('3. Missing / duplicate / unknown execution detection', () => {
    const syntheticRegistry = [
      { caseId: 'case-a', commandId: 'test-visual', specFile: 'a.spec.js', surface: 'application' },
      { caseId: 'case-b', commandId: 'test-visual', specFile: 'b.spec.js', surface: 'application' }
    ];

    test('rejects execution when registered case ID is missing', () => {
      const executions = [
        execution('case-a', 'a.png', 'test a')
      ];

      const result = validateComparisonExecutions({
        commandId: 'test-visual',
        executions,
        registry: syntheticRegistry
      });

      expect(result.ok).toBe(false);
      expect(result.missing).toEqual(['case-b']);
      expect(result.duplicates).toHaveLength(0);
      expect(result.unknownCount).toBe(0);
    });

    test('rejects duplicate execution of identical execution identity', () => {
      const executions = [
        execution('case-a', 'a.png', 'test a'),
        execution('case-b', 'b.png', 'test b'),
        // Exact duplicate of case-a
        execution('case-a', 'a.png', 'test a')
      ];

      const result = validateComparisonExecutions({
        commandId: 'test-visual',
        executions,
        registry: syntheticRegistry
      });

      expect(result.ok).toBe(false);
      expect(result.missing).toHaveLength(0);
      expect(result.duplicates).toEqual([`case-a::chromium::${execution('case-a', 'a.png', 'test a').testId}::a.png`]);
      expect(result.unknownCount).toBe(0);
    });

    test('rejects unknown case ID not declared in registry', () => {
      const executions = [
        execution('case-a', 'a.png', 'test a'),
        execution('case-b', 'b.png', 'test b'),
        execution('case-unknown', 'u.png', 'test u')
      ];

      const result = validateComparisonExecutions({
        commandId: 'test-visual',
        executions,
        registry: syntheticRegistry
      });

      expect(result.ok).toBe(false);
      expect(result.unknownCount).toBe(1);
      expect(JSON.stringify(result)).not.toContain('case-unknown');
    });

    test('VisualComparisonReporter returns failed status without mutating a passing native result', () => {
      const reporter = new VisualComparisonReporter({
        commandId: 'test-visual',
        registry: syntheticRegistry
      });

      // Execute only case-a
      const fakeTest = {
        title: 'test a',
        titlePath: () => ['suite', 'test a'],
        parent: { project: () => ({ name: 'chromium' }) },
        location: { file: path.join(repoRoot, 'a.spec.js') },
        annotations: [
          {
            type: 'visual-comparison',
            description: JSON.stringify(execution('case-a', 'a.png'))
          }
        ]
      };

      reporter.onTestEnd(fakeTest, { status: 'passed', annotations: fakeTest.annotations });
      const result = { status: 'passed' };
      expect(reporter.onEnd(result)).toEqual({ status: 'failed' });
      expect(result.status).toBe('passed');
    });
  });

  describe('4. Comment / string spoofing (AST vs regex fidelity)', () => {
    test('AST parser ignores toHaveScreenshot and expectVisualComparison in comments and strings', () => {
      const spoofSource = `
        // This is a comment mentioning .toHaveScreenshot('fake.png')
        /* Block comment: expectVisualComparison(page, 'fake-case', 'fake.png') */
        const docString = "We used to call expect(page).toHaveScreenshot('old.png')";
        const query = 'SELECT * FROM screenshots WHERE name = "toHaveScreenshot"';

        async function legitimateTest(page) {
          // expect(page).toHaveScreenshot('commented-out.png');
          await expectVisualComparison(page, 'visual:real:case', 'real.png');
        }
      `;

      // Regex approach would falsely find multiple toHaveScreenshot occurrences:
      const regexMatches = spoofSource.match(/\.toHaveScreenshot\b/g);
      expect(regexMatches.length).toBeGreaterThan(1);

      // AST parser ignores all comments and string literals:
      const scan = scanVisualComparisonAST(spoofSource);
      expect(scan.hasRawBypass).toBe(false);
      expect(scan.helperCalls).toHaveLength(1);
      expect(scan.helperCalls[0].caseId).toBe('visual:real:case');
    });
  });

  describe('5. Aborted suite & genuine earlier failure preservation', () => {
    const syntheticRegistry = [
      { caseId: 'case-1', commandId: 'test-visual', specFile: '1.spec.js', surface: 'application' },
      { caseId: 'case-2', commandId: 'test-visual', specFile: '2.spec.js', surface: 'application' }
    ];

    test('interrupted/aborted suite does not throw missing cases validation error', () => {
      const reporter = new VisualComparisonReporter({
        commandId: 'test-visual',
        registry: syntheticRegistry
      });

      // No tests completed or only 1 ran before abort
      const fakeTest = {
        title: 'test 1',
        titlePath: () => ['test 1'],
        parent: { project: () => ({ name: 'chromium' }) },
        annotations: []
      };
      reporter.onTestEnd(fakeTest, { status: 'interrupted' });

      // onEnd with interrupted status should NOT throw
      expect(() => {
        reporter.onEnd({ status: 'interrupted' });
      }).not.toThrow();
    });

    test('genuine earlier test failure is not masked by inventory validation errors', () => {
      const reporter = new VisualComparisonReporter({
        commandId: 'test-visual',
        registry: syntheticRegistry
      });

      const failedTest = {
        title: 'test failed earlier',
        titlePath: () => ['test failed earlier'],
        parent: { project: () => ({ name: 'chromium' }) },
        annotations: []
      };
      reporter.onTestEnd(failedTest, { status: 'failed' });

      // Run completed with status failed. Reporter must NOT throw another error that masks the original failure
      expect(() => {
        reporter.onEnd({ status: 'failed' });
      }).not.toThrow();
    });

    test('--list mode is a complete no-op in reporter', () => {
      const originalArgv = process.argv;
      process.argv = [...originalArgv, '--list'];
      try {
        const reporter = new VisualComparisonReporter({
          commandId: 'test-visual',
          registry: syntheticRegistry
        });
        reporter.onBegin({}, {});
        // In list mode, onEnd must not throw even if 0 cases were recorded
        expect(() => {
          reporter.onEnd({ status: 'passed' });
        }).not.toThrow();
      } finally {
        process.argv = originalArgv;
      }
    });
  });
});
