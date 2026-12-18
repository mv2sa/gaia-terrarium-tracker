'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const playwright = require('@playwright/test');
const {
  loadRegistry,
  validateComparisonExecutions
} = require('../scripts/local-ci/visual-comparison-results');
const { expectVisualComparison } = require('./visual-comparison-helper');
const VisualComparisonReporter = require('./visual-comparison-reporter');

describe('Visual comparison pure validation contract (visual-comparison-results.js)', () => {
  const registry = loadRegistry();

  test('canonical registry contains exactly 54 declared cases across 4 visual commands', () => {
    expect(registry).toHaveLength(54);
    const byCommand = {
      'test-visual': registry.filter(c => c.commandId === 'test-visual'),
      'test-arcadia-visual': registry.filter(c => c.commandId === 'test-arcadia-visual'),
      'test-evergreen-visual': registry.filter(c => c.commandId === 'test-evergreen-visual'),
      'test-settings-visual': registry.filter(c => c.commandId === 'test-settings-visual')
    };
    expect(byCommand['test-visual']).toHaveLength(34);
    expect(registry).toContainEqual(expect.objectContaining({
      caseId: 'visual:style-guide:keeper-care',
      specFile: 'tests/visual/keeper-ai-care-profiles.spec.js',
      commandId: 'test-visual'
    }));
    expect(byCommand['test-arcadia-visual']).toHaveLength(1);
    expect(byCommand['test-evergreen-visual']).toHaveLength(6);
    expect(byCommand['test-settings-visual']).toHaveLength(13);
  });

  test('valid complete executions pass validation with truthful inventory metadata', () => {
    const commandId = 'test-arcadia-visual';
    const executions = [
      {
        version: 1,
        caseId: 'visual:arcadia-browser:dashboard',
        snapshotName: 'arcadia-dashboard-desktop.png',
        project: 'chromium',
        testId: '0123456789abcdef',
        status: 'passed',
        soft: false
      }
    ];

    const result = validateComparisonExecutions({
      commandId,
      executions,
      registry,
      requireComplete: true,
      mode: 'visual'
    });

    expect(result.ok).toBe(true);
    expect(result.missing).toHaveLength(0);
    expect(result.duplicates).toHaveLength(0);
    expect(result.unknownCount).toBe(0);
    expect(result.failedComparisons).toHaveLength(0);
    expect(result.summary.completeInventory).toBe(true);
    expect(result.summary.passed).toBe(true);
  });

  test('closed schema: rejects records with missing version, missing status, or extra keys', () => {
    const valid = {
      version: 1,
      caseId: 'visual:arcadia-browser:dashboard',
      snapshotName: 'dashboard.png',
      project: 'chromium',
      testId: '0123456789abcdef',
      status: 'passed',
      soft: false
    };

    // Missing version
    const noVersion = { ...valid };
    delete noVersion.version;
    const resNoVer = validateComparisonExecutions({
      commandId: 'test-arcadia-visual',
      executions: [noVersion],
      registry,
      requireComplete: false
    });
    expect(resNoVer.ok).toBe(false);
    expect(resNoVer.malformedCount).toBe(1);

    // Missing status
    const noStatus = { ...valid };
    delete noStatus.status;
    const resNoStatus = validateComparisonExecutions({
      commandId: 'test-arcadia-visual',
      executions: [noStatus],
      registry,
      requireComplete: false
    });
    expect(resNoStatus.ok).toBe(false);
    expect(resNoStatus.malformedCount).toBe(1);

    // Extra unknown key
    const extraKey = { ...valid, extraField: 'bogus' };
    const resExtra = validateComparisonExecutions({
      commandId: 'test-arcadia-visual',
      executions: [extraKey],
      registry,
      requireComplete: false
    });
    expect(resExtra.ok).toBe(false);
    expect(resExtra.malformedCount).toBe(1);
  });

  test('strict hex testId and safe snapshot name validation', () => {
    const base = {
      version: 1,
      caseId: 'visual:arcadia-browser:dashboard',
      snapshotName: 'dashboard.png',
      project: 'chromium',
      testId: 'not-hex-id-too-short',
      status: 'passed',
      soft: false
    };

    // Invalid non-hex testId
    const resBadId = validateComparisonExecutions({
      commandId: 'test-arcadia-visual',
      executions: [base],
      registry,
      requireComplete: false
    });
    expect(resBadId.ok).toBe(false);
    expect(resBadId.malformedCount).toBe(1);

    // Unsafe snapshot name (path traversal)
    const unsafeSnap = { ...base, testId: '0123456789abcdef', snapshotName: '../../etc/passwd.png' };
    const resUnsafeSnap = validateComparisonExecutions({
      commandId: 'test-arcadia-visual',
      executions: [unsafeSnap],
      registry,
      requireComplete: false
    });
    expect(resUnsafeSnap.ok).toBe(false);
    expect(resUnsafeSnap.malformedCount).toBe(1);
  });

  test('unknown canary: counts unknown case IDs without persisting raw strings', () => {
    const executions = [
      {
        version: 1,
        caseId: 'visual:unknown:nonexistent',
        snapshotName: 'unknown.png',
        project: 'chromium',
        testId: '0123456789abcdef',
        status: 'passed',
        soft: false
      }
    ];

    const result = validateComparisonExecutions({
      commandId: 'test-arcadia-visual',
      executions,
      registry,
      requireComplete: false
    });

    expect(result.ok).toBe(false);
    expect(result.unknownCount).toBe(1);
  });

  test('duplicate canary: rejects identical caseId + project + testId + snapshotName executions', () => {
    const commandId = 'test-arcadia-visual';
    const execution = {
      version: 1,
      caseId: 'visual:arcadia-browser:dashboard',
      snapshotName: 'arcadia-dashboard.png',
      project: 'chromium',
      testId: '0123456789abcdef',
      status: 'passed',
      soft: false
    };

    const result = validateComparisonExecutions({
      commandId,
      executions: [execution, { ...execution }],
      registry,
      requireComplete: true
    });

    expect(result.ok).toBe(false);
    expect(result.duplicates).toHaveLength(1);
    expect(result.duplicates[0]).toBe('visual:arcadia-browser:dashboard::chromium::0123456789abcdef::arcadia-dashboard.png');
  });

  test('rejects unknown command ID or unknown operational mode', () => {
    expect(() => {
      validateComparisonExecutions({
        commandId: 'test-unrecognized-command',
        executions: [],
        registry
      });
    }).toThrow('ERR_UNKNOWN_COMMAND_ID');

    expect(() => {
      validateComparisonExecutions({
        commandId: 'test-visual',
        executions: [],
        registry,
        mode: 'invalid-mode'
      });
    }).toThrow('ERR_UNKNOWN_MODE');
  });

  test('browser mode canary: enforces zero comparisons and passes when empty', () => {
    const passResult = validateComparisonExecutions({
      commandId: 'browser',
      executions: [],
      registry,
      mode: 'browser'
    });

    expect(passResult.ok).toBe(true);
    expect(passResult.mode).toBe('browser');
    expect(passResult.summary.totalExecutions).toBe(0);

    const failResult = validateComparisonExecutions({
      commandId: 'browser',
      executions: [
        {
          version: 1,
          caseId: 'visual:arcadia-browser:dashboard',
          snapshotName: 'leak.png',
          project: 'chromium',
          testId: '0123456789abcdef',
          status: 'passed',
          soft: false
        }
      ],
      registry,
      mode: 'browser'
    });

    expect(failResult.ok).toBe(false);
    expect(failResult.summary.totalExecutions).toBe(1);
  });
});

describe('Visual comparison helper context and delegation contract (visual-comparison-helper.js)', () => {
  test('no runtime matcher bypass is exported', () => {
    expect(expectVisualComparison._setMatcherSeam).toBeUndefined();
    expect(expectVisualComparison.currentMatcherSeam).toBeUndefined();
  });

  test('throws fixed error code when invoked outside active Playwright test context', async () => {
    const spy = jest.spyOn(playwright.test, 'info').mockImplementation(() => null);
    try {
      await expect(
        expectVisualComparison({}, 'visual:backup-selective:card', 'snap.png')
      ).rejects.toThrow('ERR_VISUAL_CONTEXT_REQUIRED');
    } finally {
      spy.mockRestore();
    }
  });

  test('throws fixed error code when testInfo.file or testInfo.project is missing', async () => {
    const spyNoFile = jest.spyOn(playwright.test, 'info').mockImplementation(() => ({
      file: '',
      project: { name: 'chromium' }
    }));
    try {
      await expect(
        expectVisualComparison({}, 'visual:backup-selective:card', 'snap.png')
      ).rejects.toThrow('ERR_VISUAL_FILE_REQUIRED');
    } finally {
      spyNoFile.mockRestore();
    }

    const spyNoProj = jest.spyOn(playwright.test, 'info').mockImplementation(() => ({
      file: path.join(process.cwd(), 'tests/visual/backup-selective.spec.js'),
      project: null
    }));
    try {
      await expect(
        expectVisualComparison({}, 'visual:backup-selective:card', 'snap.png')
      ).rejects.toThrow('ERR_VISUAL_PROJECT_REQUIRED');
    } finally {
      spyNoProj.mockRestore();
    }
  });

  test('throws fixed error codes for unregistered caseId or spec mismatch with no raw strings in error', async () => {
    const spyInfo = jest.spyOn(playwright.test, 'info').mockImplementation(() => ({
      file: path.join(process.cwd(), 'tests/smoke/wrong-spec.spec.js'),
      project: { name: 'chromium' },
      annotations: [],
      errors: []
    }));

    try {
      // Unregistered caseId
      await expect(
        expectVisualComparison({}, 'visual:unregistered:bogus', 'snap.png')
      ).rejects.toThrow('ERR_VISUAL_UNREGISTERED_CASE');

      // Spec mismatch
      await expect(
        expectVisualComparison({}, 'visual:backup-selective:card', 'snap.png')
      ).rejects.toThrow('ERR_VISUAL_SPEC_MISMATCH');
    } finally {
      spyInfo.mockRestore();
    }
  });

  test('hard failure canary: records failed status and re-throws original error', async () => {
    const annotations = [];
    const spyInfo = jest.spyOn(playwright.test, 'info').mockImplementation(() => ({
      testId: 'native-test-12345',
      repeatEachIndex: 0,
      retry: 0,
      file: path.join(process.cwd(), 'tests/visual/backup-selective.spec.js'),
      project: { name: 'chromium' },
      annotations,
      errors: []
    }));

    const originalError = new Error('Screenshot mismatch 12.5% diff');
    const spyExpect = jest.spyOn(playwright, 'expect').mockImplementation(() => ({
      toHaveScreenshot: async () => {
        throw originalError;
      }
    }));

    try {
      await expect(
        expectVisualComparison({}, 'visual:backup-selective:card', 'snap.png')
      ).rejects.toThrow('Screenshot mismatch 12.5% diff');

      expect(annotations).toHaveLength(1);
      const recorded = JSON.parse(annotations[0].description);
      expect(recorded.version).toBe(1);
      expect(recorded.caseId).toBe('visual:backup-selective:card');
      expect(recorded.status).toBe('failed');
      expect(recorded.soft).toBe(false);
      expect(recorded.testId).toMatch(/^[a-f0-9]{16}$/);
    } finally {
      spyExpect.mockRestore();
      spyInfo.mockRestore();
    }
  });

  test('soft canary: inspects errors delta and records soft failed status', async () => {
    const annotations = [];
    const errors = [];
    const spyInfo = jest.spyOn(playwright.test, 'info').mockImplementation(() => ({
      testId: 'native-test-soft-12345',
      repeatEachIndex: 0,
      retry: 0,
      file: path.join(process.cwd(), 'tests/visual/backup-selective.spec.js'),
      project: { name: 'chromium' },
      annotations,
      errors
    }));

    const spyExpect = jest.spyOn(playwright, 'expect').mockImplementation(() => ({}));
    spyExpect.soft = jest.fn().mockImplementation(() => ({
      toHaveScreenshot: async () => {
        errors.push(new Error('Soft error delta'));
      }
    }));

    try {
      await expectVisualComparison.soft({}, 'visual:backup-selective:card', 'snap.png');

      expect(annotations).toHaveLength(1);
      const recorded = JSON.parse(annotations[0].description);
      expect(recorded.version).toBe(1);
      expect(recorded.caseId).toBe('visual:backup-selective:card');
      expect(recorded.status).toBe('failed');
      expect(recorded.soft).toBe(true);
      expect(recorded.testId).toMatch(/^[a-f0-9]{16}$/);
    } finally {
      spyExpect.mockRestore();
      spyInfo.mockRestore();
    }
  });

  test('abort canary: timed out test does not record completed comparison', async () => {
    const annotations = [];
    const spyInfo = jest.spyOn(playwright.test, 'info').mockImplementation(() => ({
      status: 'timedOut',
      testId: 'abort-test-id',
      file: path.join(process.cwd(), 'tests/visual/backup-selective.spec.js'),
      project: { name: 'chromium' },
      annotations,
      errors: []
    }));

    const spyExpect = jest.spyOn(playwright, 'expect').mockImplementation(() => ({
      toHaveScreenshot: async () => {
        const err = new Error('Test timeout exceeded.');
        err.name = 'TimeoutError';
        throw err;
      }
    }));

    try {
      await expect(
        expectVisualComparison({}, 'visual:backup-selective:card', 'snap.png')
      ).rejects.toThrow('Test timeout exceeded.');

      expect(annotations).toHaveLength(0);
    } finally {
      spyExpect.mockRestore();
      spyInfo.mockRestore();
    }
  });
});

describe('Report file security, budget, and atomic replacement', () => {
  let cwd, dir, targetPath, cwdSpy;
  beforeEach(() => {
    cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'visual-report-unit-')));
    dir = path.join(cwd, '.local-ci-tmp', 'visual-comparisons');
    targetPath = path.join(dir, 'test-arcadia-visual.json');
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(cwd);
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    fs.rmSync(cwd, { recursive: true });
  });

  test('reporters share only a verified private directory and refuse an unsafe winner', () => {
    const arcadia = new VisualComparisonReporter({ commandId: 'test-arcadia-visual' });
    const evergreen = new VisualComparisonReporter({ commandId: 'test-evergreen-visual' });
    const style = new VisualComparisonReporter({ commandId: 'test-visual' });
    const settings = new VisualComparisonReporter({ commandId: 'test-settings-visual' });
    arcadia._writeReportFile({ summary: {} }, true);
    evergreen._writeReportFile({ summary: {} }, true);
    style._writeReportFile({ summary: {} }, true);
    settings._writeReportFile({ summary: {} }, true);
    expect(fs.readdirSync(dir).sort()).toEqual([
      'test-arcadia-visual.json', 'test-evergreen-visual.json', 'test-settings-visual.json', 'test-visual.json'
    ]);
    fs.chmodSync(dir, 0o755);
    expect(() => evergreen._writeReportFile({ summary: {} }, false)).toThrow('ERR_UNSAFE_REPORT_DIR');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'test-evergreen-visual.json'))).ok).toBe(true);
  });

  test.each([
    ['test-visual', ['node', 'playwright', 'test', '--config=playwright.config.js', '--workers=1', '--output=test-results/test-visual']],
    ['test-arcadia-visual', ['node', 'playwright', 'test', '--config=playwright.arcadia.config.js', '--grep', '@visual', '--workers=1', '--output=test-results/test-arcadia-visual']],
    ['test-evergreen-visual', ['node', 'playwright', 'test', '--config=playwright.evergreen.config.js', '--grep', '@visual', '--workers=1', '--output=test-results/test-evergreen-visual']],
    ['test-settings-visual', ['node', 'playwright', 'test', '--config=playwright.settings-visual.config.js', '--workers=1', '--output=test-results/test-settings-visual']]
  ])('canonical visual command %s keeps full inventory role when isolated --output is passed', (commandId, argv) => {
    const originalArgv = process.argv;
    process.argv = argv;
    try {
      const reporter = new VisualComparisonReporter({ commandId });
      reporter.onBegin({}, {});
      expect(reporter.role).toBe('visual-full');
      expect(reporter.mode).toBe('visual');
      expect(reporter.requireComplete).toBe(true);
    } finally {
      process.argv = originalArgv;
    }
  });

  test('preserves existing valid report inode and content on failed write', () => {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const originalContent = JSON.stringify({ authority: false, version: 1, original: true });
    fs.writeFileSync(targetPath, originalContent, { mode: 0o600 });
    const originalStat = fs.statSync(targetPath);

    const reporter = new VisualComparisonReporter({ commandId: 'test-arcadia-visual' });
    reporter.recorded = [
      {
        version: 1,
        caseId: 'visual:arcadia-browser:dashboard',
        snapshotName: 'x'.repeat(1024 * 1024 + 10), // oversize, exceeds 1 MiB
        project: 'chromium',
        testId: '0123456789abcdef',
        status: 'passed',
        soft: false
      }
    ];

    const validation = {
      ok: true,
      summary: { completeInventory: true, registeredCases: 1, executedCases: 1, totalExecutions: 1 },
      missing: [],
      duplicates: [],
      unknownCount: 0
    };

    expect(() => {
      reporter._writeReportFile(validation, true);
    }).toThrow('ERR_REPORT_SIZE_EXCEEDED');

    // Verify existing target was PRESERVED
    expect(fs.existsSync(targetPath)).toBe(true);
    const postStat = fs.statSync(targetPath);
    expect(postStat.ino).toBe(originalStat.ino);
    expect(fs.readFileSync(targetPath, 'utf8')).toBe(originalContent);
  });

  test('symlink directory safety: refuses symlink directory and leaves target mode unchanged', () => {
    const realDir = path.join(cwd, '.local-ci-tmp', 'real-external-dir');
    const symlinkDir = path.join(cwd, '.local-ci-tmp', 'symlink-parent-dir');

    if (!fs.existsSync(realDir)) {
      fs.mkdirSync(realDir, { recursive: true, mode: 0o755 });
    }
    if (fs.existsSync(symlinkDir)) {
      fs.unlinkSync(symlinkDir);
    }
    fs.symlinkSync(realDir, symlinkDir);

    const preStat = fs.statSync(realDir);

    const reporter = new VisualComparisonReporter({ commandId: 'test-arcadia-visual' });
    const spyCwd = jest.spyOn(process, 'cwd').mockReturnValue(symlinkDir);

    try {
      expect(() => {
        reporter._writeReportFile({ summary: {} }, false);
      }).toThrow('ERR_UNSAFE_ROOT');

      // Verify realDir mode was NOT altered
      const postStat = fs.statSync(realDir);
      expect(postStat.mode).toBe(preStat.mode);
    } finally {
      spyCwd.mockRestore();
      if (fs.existsSync(symlinkDir)) fs.unlinkSync(symlinkDir);
      if (fs.existsSync(realDir)) fs.rmdirSync(realDir);
    }
  });

  test('report retention failure blocks a complete passing inventory', () => {
    const reporter = new VisualComparisonReporter({ commandId: 'test-arcadia-visual' });
    reporter.recorded = [{ version: 1, caseId: 'visual:arcadia-browser:dashboard', snapshotName: 'dashboard.png',
      project: 'chromium', testId: '0123456789abcdef', status: 'passed', soft: false }];
    const spy = jest.spyOn(reporter, '_writeReportFile').mockImplementation(() => { throw new Error('PRIVATE_REPORT_ERROR'); });
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(reporter.onEnd({ status: 'passed' })).toEqual({ status: 'failed' });
      expect(errors.mock.calls.flat().join(' ')).toContain('reportWriteError: ERR_REPORT_WRITE_FAILED');
      expect(errors.mock.calls.flat().join(' ')).not.toContain('PRIVATE_REPORT_ERROR');
    } finally { spy.mockRestore(); errors.mockRestore(); }
  });

  test('reports unsafe roots and existing pending files using safe codes', () => {
    const reporter = new VisualComparisonReporter({ commandId: 'test-arcadia-visual' });
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    const write = jest.spyOn(reporter, '_writeReportFile').mockImplementationOnce(() => { throw new Error('ERR_UNSAFE_ROOT'); });
    try {
      reporter.onEnd({ status: 'passed' });
      expect(errors.mock.calls.flat().join(' ')).toContain('reportWriteError: ERR_UNSAFE_ROOT');
      write.mockRestore();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'test-arcadia-visual.pending'), 'pending', { mode: 0o600 });
      reporter.onEnd({ status: 'passed' });
      expect(errors.mock.calls.flat().join(' ')).toContain('reportWriteError: ERR_PENDING_FILE_EXISTS');
    } finally { write.mockRestore(); errors.mockRestore(); }
  });
  test('unsafe directory diagnostics identify the path and mode without relaxing inventory', () => {
    const reporter = new VisualComparisonReporter({ commandId: 'test-arcadia-visual' });
    const parent = path.join(cwd, '.local-ci-tmp');
    fs.mkdirSync(parent, { mode: 0o700 });
    fs.chmodSync(parent, 0o775);
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => reporter._writeReportFile({ summary: {} }, false)).toThrow(`ERR_UNSAFE_PARENT_DIR: ${parent} (mode 0775)`);
      expect(reporter.onEnd({ status: 'passed' })).toEqual({ status: 'failed' });
      expect(errors.mock.calls.flat().join(' ')).toContain(`${parent} (mode 0775)`);
      fs.chmodSync(parent, 0o700);
      fs.chmodSync(cwd, 0o775);
      expect(() => reporter._writeReportFile({ summary: {} }, false)).toThrow(`ancestor ${cwd} (mode 0775)`);
      fs.chmodSync(cwd, 0o700);
      expect(reporter.onEnd({ status: 'passed' })).toEqual({ status: 'failed' });
    } finally { fs.chmodSync(cwd, 0o700); errors.mockRestore(); }
  });
  test('a previously failed attempt cannot be reported as a successful completed run', () => {
    const reporter = new VisualComparisonReporter({ commandId: 'test-arcadia-visual' });
    reporter.hasGenuineFailure = true;
    reporter.recorded = [{ version: 1, caseId: 'visual:arcadia-browser:dashboard', snapshotName: 'dashboard.png',
      project: 'chromium', testId: '0123456789abcdef', status: 'passed', soft: false }];
    expect(reporter.onEnd({ status: 'passed' })).toEqual({ status: 'failed' });
    expect(JSON.parse(fs.readFileSync(targetPath, 'utf8'))).toMatchObject({ ok: false, summary: { passed: false } });
  });
});
