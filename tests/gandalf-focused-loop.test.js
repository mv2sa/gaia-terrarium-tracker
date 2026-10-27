'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { runNodeTests } = require('../scripts/local-ci/node-tests');

describe('Gandalf GD-01 focused diagnostic loop', () => {
  let root;
  let logger;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gandalf-focused-'));
    for (const dir of ['lib', 'routes', 'scripts']) {
      fs.mkdirSync(path.join(root, dir));
    }
    fs.writeFileSync(path.join(root, 'server.js'), 'module.exports = 1;');
    fs.writeFileSync(path.join(root, 'lib/a.js'), 'module.exports = 2;');
    logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function coverage(file, hit = 1) {
    const loc = { start: { line: 1, column: 0 }, end: { line: 1, column: 19 } };
    return { path: file, s: { 0: hit }, f: {}, b: {}, statementMap: { 0: loc }, fnMap: {}, branchMap: {} };
  }

  function configResult() {
    return {
      status: 0,
      stdout: JSON.stringify({
        globalConfig: {
          collectCoverage: true,
          coverageProvider: 'babel',
          collectCoverageFrom: ['server.js', 'lib/**/*.js', 'routes/**/*.js', 'scripts/**/*.js']
        },
        configs: [{
          rootDir: root,
          roots: [root],
          testMatch: ['**/*.test.js'],
          testRegex: [],
          testPathIgnorePatterns: [],
          coveragePathIgnorePatterns: ['/node_modules/'],
          setupFiles: [],
          setupFilesAfterEnv: [],
          forceCoverageMatch: [],
          modulePathIgnorePatterns: []
        }]
      })
    };
  }

  test('focused pass vs full fail: focused diagnostic passes without full-inventory coverage judgment while unfocused full run fails', () => {
    // Spawn mock: for focused runs (no --showConfig), returns success status 0.
    // For full runs (--showConfig then Jest), writes partial coverage (only server.js, omitting lib/a.js).
    const spawn = jest.fn((_node, args) => {
      if (args.includes('--showConfig')) return configResult();
      const dirArg = args.find(arg => arg.startsWith('--coverageDirectory='));
      if (dirArg) {
        const dir = dirArg.split('=')[1];
        const partialMap = {
          [path.join(root, 'server.js')]: coverage(path.join(root, 'server.js'), 1)
          // lib/a.js is omitted, so full inventory evaluation fails!
        };
        fs.writeFileSync(path.join(dir, 'coverage-final.json'), JSON.stringify(partialMap));
      }
      return { status: 0 };
    });

    // 1. Focused run: succeeds as a diagnostic
    const focusedResult = runNodeTests({ rootDir: root, args: ['tests/setup-checks.test.js'], spawn, logger });
    expect(focusedResult.exitCode).toBe(0);
    expect(focusedResult.fullRun).toBe(false);
    expect(fs.existsSync(path.join(root, 'coverage/node-policy.json'))).toBe(false);
    expect(focusedResult.evaluation.fullRun).toBe(false);
    expect(focusedResult.evaluation.pass).toBe(true);
    expect(focusedResult.evaluation.focused).toBe(true);
    expect(focusedResult.cleanup).toEqual({ removed: true, runId: path.basename(focusedResult.runDir) });
    expect(fs.existsSync(focusedResult.runDir)).toBe(false);

    // 2. Unfocused full run: fails closed because lib/a.js is missing from coverage inventory
    const fullResult = runNodeTests({ rootDir: root, args: [], spawn, logger });
    expect(fullResult.exitCode).toBe(1);
    expect(fullResult.fullRun).toBe(false);
    expect(fullResult.evaluation.pass).toBe(false);
    expect(fullResult.evaluation.errors).toContain('MISSING_COVERAGE_SOURCE: lib/a.js');
  });

  test('receipt separation: focused run never modifies or overwrites existing conventional full coverage evidence', () => {
    const coverageDir = path.join(root, 'coverage');
    fs.mkdirSync(coverageDir);
    const originalPolicy = JSON.stringify({ pass: true, fullRun: true, runId: 'prior-full-run', timestamp: 12345 });
    const originalSummary = JSON.stringify({ total: { statements: { total: 10, covered: 10, pct: 100 } } });
    const originalFinal = JSON.stringify({ 'prior.js': {} });
    fs.writeFileSync(path.join(coverageDir, 'node-policy.json'), originalPolicy);
    fs.writeFileSync(path.join(coverageDir, 'coverage-summary.json'), originalSummary);
    fs.writeFileSync(path.join(coverageDir, 'coverage-final.json'), originalFinal);

    const spawn = jest.fn(() => ({ status: 0 }));

    const result = runNodeTests({ rootDir: root, args: ['a.test.js'], spawn, logger });
    expect(result.exitCode).toBe(0);
    expect(result.fullRun).toBe(false);

    // Existing conventional evidence is completely untouched
    expect(fs.readFileSync(path.join(coverageDir, 'node-policy.json'), 'utf8')).toBe(originalPolicy);
    expect(fs.readFileSync(path.join(coverageDir, 'coverage-summary.json'), 'utf8')).toBe(originalSummary);
    expect(fs.readFileSync(path.join(coverageDir, 'coverage-final.json'), 'utf8')).toBe(originalFinal);

    // Focused run returned policy evaluation and immediately removed its runDir on success
    expect(result.evaluation.fullRun).toBe(false);
    expect(result.evaluation.runId).toBe(path.basename(result.runDir));
    expect(result.cleanup).toEqual({ removed: true, runId: path.basename(result.runDir) });
    expect(fs.existsSync(result.runDir)).toBe(false);
  });

  test('focused run outputs run-owned, clear diagnostic banner', () => {
    const spawn = jest.fn(() => ({ status: 0 }));
    const result = runNodeTests({ rootDir: root, args: ['tests/setup-checks.test.js'], spawn, logger });
    expect(result.exitCode).toBe(0);

    const runId = path.basename(result.runDir);
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining(`Diagnostic run (${runId})`));
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('Full-inventory coverage judgment skipped'));
  });

  test('rejects unsupported flags fail-closed before executing Jest', () => {
    const spawn = jest.fn(() => ({ status: 0 }));
    for (const flag of ['--coverage=false', '--watch', '--bail', '--config=custom.js', '--passWithNoTests']) {
      const result = runNodeTests({ rootDir: root, args: [flag], spawn, logger });
      expect(result.exitCode).toBe(1);
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  test('focused test failure returns exitCode 1 and preserves existing coverage evidence', () => {
    const coverageDir = path.join(root, 'coverage');
    fs.mkdirSync(coverageDir);
    fs.writeFileSync(path.join(coverageDir, 'node-policy.json'), 'durable-prior-evidence');

    const spawn = jest.fn(() => ({ status: 1 }));
    const result = runNodeTests({ rootDir: root, args: ['failing.test.js'], spawn, logger });
    expect(result.exitCode).toBe(1);
    expect(result.fullRun).toBe(false);
    expect(fs.readFileSync(path.join(coverageDir, 'node-policy.json'), 'utf8')).toBe('durable-prior-evidence');
    expect(result.cleanup).toEqual({ removed: false, runId: path.basename(result.runDir), retained: true });
    expect(fs.existsSync(result.runDir)).toBe(true);
    expect(fs.existsSync(path.join(result.runDir, 'owner.json'))).toBe(true);
  });

  test('two focused successes leave zero owned focused run dirs while unrelated and conventional coverage remain untouched', () => {
    // 1. Setup unrelated run and conventional coverage evidence
    const scratch = path.join(root, '.local-ci-tmp');
    const unrelatedDir = path.join(scratch, 'unrelated-task-run');
    fs.mkdirSync(unrelatedDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(unrelatedDir, 'artifact.json'), '{"unrelated":true}');

    const coverageDir = path.join(root, 'coverage');
    fs.mkdirSync(coverageDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(coverageDir, 'node-policy.json'), 'conventional-policy');

    const spawn = jest.fn(() => ({ status: 0 }));

    // 2. First focused success
    const res1 = runNodeTests({ rootDir: root, args: ['tests/one.test.js'], spawn, logger });
    expect(res1.exitCode).toBe(0);
    expect(res1.cleanup.removed).toBe(true);
    expect(fs.existsSync(res1.runDir)).toBe(false);

    // 3. Second focused success
    const res2 = runNodeTests({ rootDir: root, args: ['tests/two.test.js'], spawn, logger });
    expect(res2.exitCode).toBe(0);
    expect(res2.cleanup.removed).toBe(true);
    expect(fs.existsSync(res2.runDir)).toBe(false);

    // 4. Verify zero owned focused run dirs remain in the diagnostics container
    const diagDir = path.join(scratch, 'node-diagnostics');
    const remainingOwned = fs.readdirSync(diagDir);
    expect(remainingOwned).toEqual([]);

    // 5. Unrelated run and conventional coverage are completely untouched
    expect(fs.readFileSync(path.join(unrelatedDir, 'artifact.json'), 'utf8')).toBe('{"unrelated":true}');
    expect(fs.readFileSync(path.join(coverageDir, 'node-policy.json'), 'utf8')).toBe('conventional-policy');

    // 6. Now execute a failed focused run; verify failure is retained and diagnosed
    const failSpawn = jest.fn(() => ({ status: 1 }));
    const failRes = runNodeTests({ rootDir: root, args: ['tests/fail.test.js'], spawn: failSpawn, logger });
    expect(failRes.exitCode).toBe(1);
    expect(failRes.cleanup.removed).toBe(false);
    expect(failRes.cleanup.retained).toBe(true);
    expect(fs.existsSync(failRes.runDir)).toBe(true);
    expect(fs.existsSync(path.join(failRes.runDir, 'owner.json'))).toBe(true);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(`Diagnostic run (${path.basename(failRes.runDir)}) failed`));
  });

  test('cleanup failure logs distinct warning, retains owned run, and does not alter success gate verdict', () => {
    const customFs = {
      ...fs,
      rmSync: jest.fn().mockImplementation(() => {
        throw Object.assign(new Error('Device busy'), { code: 'EBUSY' });
      })
    };

    const spawn = jest.fn(() => ({ status: 0 }));
    const result = runNodeTests({ rootDir: root, args: ['tests/setup.test.js'], spawn, logger, fsImpl: customFs });

    // Verdict remains success (exitCode 0)
    expect(result.exitCode).toBe(0);
    expect(result.cleanup.removed).toBe(false);
    expect(result.cleanup.reason).toBe('CLEANUP_FAILED');

    // Warning logged distinctly
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Diagnostic cleanup warning: CLEANUP_FAILED'));

    // Directory and its owner token are retained
    expect(fs.existsSync(result.runDir)).toBe(true);
    expect(fs.existsSync(path.join(result.runDir, 'owner.json'))).toBe(true);
  });
});
