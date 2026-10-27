'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  FlakeLedger,
  createFlakeLedger,
  normalizeOutcome,
  normalizeStatus,
  isComparableOutcome,
  makeComparableKey,
  findSuspectedFlakes
} = require('../scripts/local-ci/flake-ledger');
const {
  detectFlakyTests,
  buildCommands,
  getRunnerForFile,
  resolvePlaywrightConfig,
  validateOptions,
  parseCliArgs,
  normalizeSeed,
  computeFingerprints,
  parseTestReport
} = require('../scripts/detect-flaky-tests');

describe('Flake Ledger (scripts/local-ci/flake-ledger.js)', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flake-ledger-test-'));
    fs.chmodSync(tempDir, 0o700);
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {}
  });

  test('normalizes outcomes and handles statuses correctly', () => {
    const raw = {
      testId: 'tests/example.test.js::adds numbers',
      status: 'pass',
      candidate: 'cand123',
      toolset: 'tool456',
      environment: 'env789',
      seed: 42,
      attempt: 1,
      durationMs: 15
    };
    const normalized = normalizeOutcome(raw);
    expect(normalized).toMatchObject({
      testId: 'tests/example.test.js::adds numbers',
      status: 'passed',
      candidate: 'cand123',
      toolset: 'tool456',
      environment: 'env789',
      seed: '42',
      attempt: 1,
      durationMs: 15,
      incompleteIdentity: false
    });

    expect(normalizeStatus('failed')).toBe('failed');
    expect(normalizeStatus('FAILURE')).toBe('failed');
    expect(normalizeStatus('skip')).toBe('skipped');
    expect(normalizeStatus('cancelled')).toBe('cancelled');
    expect(normalizeStatus('missing')).toBe('missing');
    expect(normalizeStatus('unknown_error')).toBe('infra_failure');
  });

  test('treats missing/unknown identity fields as incomplete and incomparable', () => {
    const rawUnknown = {
      testId: 'tests/example.test.js::one',
      status: 'passed',
      candidate: 'unknown-candidate',
      toolset: 'tool1',
      environment: 'env1'
    };
    const normalized = normalizeOutcome(rawUnknown);
    expect(normalized.incompleteIdentity).toBe(true);
    expect(isComparableOutcome(normalized)).toBe(false);

    const rawMissing = {
      testId: 'tests/example.test.js::two',
      status: 'passed',
      candidate: '',
      toolset: 'tool1',
      environment: 'env1'
    };
    const normalized2 = normalizeOutcome(rawMissing);
    expect(normalized2.incompleteIdentity).toBe(true);
    expect(isComparableOutcome(normalized2)).toBe(false);
  });

  test('delimiter-collision-safe key via JSON array', () => {
    const o1 = { candidate: 'a::b', toolset: 'c', environment: 'd', testId: 't', seed: 's' };
    const o2 = { candidate: 'a', toolset: 'b::c', environment: 'd', testId: 't', seed: 's' };
    expect(makeComparableKey(o1)).not.toBe(makeComparableKey(o2));
    expect(makeComparableKey(o1)).toBe(JSON.stringify(['a::b', 'c', 'd', 't', 's']));
  });

  test('rejects malformed raw outcomes missing testId or non-object', () => {
    expect(() => normalizeOutcome(null)).toThrow('INVALID_OUTCOME');
    expect(() => normalizeOutcome({})).toThrow('INVALID_OUTCOME');
    expect(() => normalizeOutcome({ testId: '  ' })).toThrow('INVALID_OUTCOME');
    expect(() => normalizeOutcome({ testId: 'a'.repeat(600) })).toThrow('INVALID_OUTCOME');
  });

  test('identifies comparable outcomes and excludes infra/skip/cancel', () => {
    const base = { candidate: 'c1', toolset: 't1', environment: 'e1', testId: 't1', seed: '42' };
    expect(isComparableOutcome({ ...base, status: 'passed' })).toBe(true);
    expect(isComparableOutcome({ ...base, status: 'failed' })).toBe(true);
    expect(isComparableOutcome({ ...base, status: 'skipped' })).toBe(false);
    expect(isComparableOutcome({ ...base, status: 'infra_failure' })).toBe(false);
    expect(isComparableOutcome({ ...base, status: 'cancelled' })).toBe(false);
    expect(isComparableOutcome({ ...base, status: 'missing' })).toBe(false);
  });

  test('detects suspected nondeterminism only when same identity has both pass and fail', () => {
    const base = {
      testId: 'tests/setup.test.js',
      candidate: 'c1',
      toolset: 't1',
      environment: 'e1',
      seed: '100'
    };

    const records = [
      normalizeOutcome({ ...base, status: 'failed', attempt: 1 }),
      normalizeOutcome({ ...base, status: 'passed', attempt: 2 }),
      normalizeOutcome({ testId: 'tests/other.test.js', candidate: 'c1', toolset: 't1', environment: 'e1', seed: '100', status: 'infra_failure' }),
      normalizeOutcome({ testId: 'tests/other.test.js', candidate: 'c1', toolset: 't1', environment: 'e1', seed: '100', status: 'passed' })
    ];

    const flakes = findSuspectedFlakes(records);
    expect(flakes).toHaveLength(1);
    expect(flakes[0]).toMatchObject({
      testId: 'tests/setup.test.js',
      candidate: 'c1',
      toolset: 't1',
      environment: 'e1',
      seed: '100',
      passes: 1,
      failures: 1,
      totalAttempts: 2,
      suspectedFlake: true
    });
  });

  test('atomic persistence saves and loads safely in caller-provided private directory', () => {
    const ledger = createFlakeLedger({ directory: tempDir, maxEntries: 10 });
    ledger.recordOutcome({
      testId: 'tests/a.test.js',
      status: 'passed',
      candidate: 'c1',
      toolset: 't1',
      environment: 'e1',
      seed: '123'
    });
    ledger.recordOutcome({
      testId: 'tests/a.test.js',
      status: 'failed',
      candidate: 'c1',
      toolset: 't1',
      environment: 'e1',
      seed: '123'
    });

    ledger.save();

    const loadedLedger = createFlakeLedger({ directory: tempDir });
    loadedLedger.load();
    expect(loadedLedger.getEntries()).toHaveLength(2);
    expect(loadedLedger.getSuspectedFlakes()).toHaveLength(1);
  });

  test('enforces bounded entries and bounded bytes', () => {
    const ledger = createFlakeLedger({ directory: tempDir, maxEntries: 3, maxBytes: 500 });
    for (let i = 1; i <= 10; i++) {
      ledger.recordOutcome({
        testId: `tests/test-${i}.test.js`,
        status: 'passed',
        candidate: 'c',
        toolset: 't',
        environment: 'e'
      });
    }
    expect(ledger.getEntries().length).toBeLessThanOrEqual(3);

    ledger.save();
    const targetFile = path.join(tempDir, 'flake-ledger.json');
    const bytes = fs.statSync(targetFile).size;
    expect(bytes).toBeLessThanOrEqual(500);
  });

  test('rejects maxBytes less than minimal envelope', () => {
    expect(() => createFlakeLedger({ directory: tempDir, maxBytes: 10 })).toThrow('INVALID_MAX_BYTES');
  });

  test('rejects unsafe directory or target when symlinks are present', () => {
    const realDir = path.join(tempDir, 'real-dir');
    fs.mkdirSync(realDir, { mode: 0o700 });
    const symlinkDir = path.join(tempDir, 'symlink-dir');
    fs.symlinkSync(realDir, symlinkDir);

    const ledger = createFlakeLedger({ directory: symlinkDir });
    expect(() => ledger.save()).toThrow('UNSAFE_LEDGER_DIRECTORY');

    const safeDir = path.join(tempDir, 'safe-dir');
    fs.mkdirSync(safeDir, { mode: 0o700 });
    const targetFile = path.join(safeDir, 'flake-ledger.json');
    const outsideFile = path.join(tempDir, 'outside.json');
    fs.writeFileSync(outsideFile, '{}', { mode: 0o600 });
    fs.symlinkSync(outsideFile, targetFile);

    const ledger2 = createFlakeLedger({ directory: safeDir });
    expect(() => ledger2.save()).toThrow('UNSAFE_LEDGER_FILE');
  });

  test('prevents overwriting foreign JSON file under ledger directory', () => {
    const safeDir = path.join(tempDir, 'foreign-check');
    fs.mkdirSync(safeDir, { mode: 0o700 });
    const targetFile = path.join(safeDir, 'flake-ledger.json');
    fs.writeFileSync(targetFile, JSON.stringify({ name: 'unrelated-package', version: '2.0.0' }), { mode: 0o600 });

    const ledger = createFlakeLedger({ directory: safeDir });
    ledger.recordOutcome({ testId: 'tests/a.test.js', status: 'passed', candidate: 'c', toolset: 't', environment: 'e' });
    expect(() => ledger.save()).toThrow('FOREIGN_JSON_OVERWRITE_PREVENTED');
  });

  test('fails on lock contention when concurrent ledger operation is in progress', () => {
    const safeDir = path.join(tempDir, 'lock-check');
    fs.mkdirSync(safeDir, { mode: 0o700 });
    const lockDir = path.join(safeDir, '.flake-ledger.lock');
    fs.mkdirSync(lockDir, { mode: 0o700 });

    const ledger = createFlakeLedger({ directory: safeDir });
    ledger.recordOutcome({ testId: 'tests/a.test.js', status: 'passed', candidate: 'c', toolset: 't', environment: 'e' });
    expect(() => ledger.save()).toThrow('LEDGER_LOCK_CONTENTION');
  });

  test('checks file size before reading on load', () => {
    const safeDir = path.join(tempDir, 'oversize-check');
    fs.mkdirSync(safeDir, { mode: 0o700 });
    const targetFile = path.join(safeDir, 'flake-ledger.json');
    fs.writeFileSync(targetFile, JSON.stringify({ version: 1, entries: [] }), { mode: 0o600 });

    const ledger = createFlakeLedger({ directory: safeDir, maxBytes: 32 });
    // Write more bytes than maxBytes (32)
    fs.writeFileSync(targetFile, JSON.stringify({ version: 1, entries: [{ a: 'long string content here' }] }), { mode: 0o600 });
    expect(() => ledger.load()).toThrow('OVERSIZE_LEDGER_FILE');
  });
});

describe('Detect Flaky Tests (scripts/detect-flaky-tests.js)', () => {
  const root = path.resolve(__dirname, '..');
  const validJestFile = 'tests/setup-checks.test.js';
  const validVitestFile = 'tests/frontend/reports-view-model.vitest.js';
  const validPlaywrightSmokeFile = 'tests/smoke/dashboard-smoke.spec.js';
  const validPytestFile = 'vision/tests/test_analysis_profile.py';

  test('getRunnerForFile resolves runner from file naming conventions', () => {
    expect(getRunnerForFile('tests/setup-checks.test.js')).toBe('jest');
    expect(getRunnerForFile('tests/smoke/overview.spec.js')).toBe('playwright');
    expect(getRunnerForFile('tests/frontend/view-model.vitest.js')).toBe('vitest');
    expect(getRunnerForFile('sensors/test_sensor.py')).toBe('pytest');
    expect(getRunnerForFile('unknown.txt')).toBeNull();
  });

  test('resolvePlaywrightConfig dispatches appropriate config for smoke, arcadia, evergreen, visual', () => {
    expect(resolvePlaywrightConfig(['tests/smoke/a.spec.js'])).toBe('playwright.smoke.config.js');
    expect(resolvePlaywrightConfig(['tests/arcadia-browser/b.spec.js'])).toBe('playwright.arcadia.config.js');
    expect(resolvePlaywrightConfig(['tests/evergreen-browser/c.spec.js'])).toBe('playwright.evergreen.config.js');
    expect(resolvePlaywrightConfig(['tests/evergreen-browser-owner/d.spec.js'])).toBe('playwright.evergreen-owner.config.js');
    expect(resolvePlaywrightConfig(['tests/visual/e.spec.js'])).toBe('playwright.config.js');

    expect(() => resolvePlaywrightConfig(['tests/smoke/a.spec.js', 'tests/visual/e.spec.js'])).toThrow('MIXED_PLAYWRIGHT_FAMILIES_REJECTED');
  });

  test('normalizeSeed validates signed 32-bit integer or generates one', () => {
    const s1 = normalizeSeed(12345);
    expect(s1).toBe(12345);

    const s2 = normalizeSeed('-9999');
    expect(s2).toBe(-9999);

    const generated = normalizeSeed(null);
    expect(Number.isInteger(generated)).toBe(true);
    expect(generated).toBeGreaterThanOrEqual(-2147483648);
    expect(generated).toBeLessThanOrEqual(2147483647);

    expect(() => normalizeSeed(3000000000)).toThrow('MALFORMED_SEED');
    expect(() => normalizeSeed('invalid')).toThrow('MALFORMED_SEED');
  });

  test('parseCliArgs handles help, dry-run, and rejects missing option values', () => {
    expect(parseCliArgs(['--help'])).toEqual({ showHelp: true });
    expect(parseCliArgs(['-h'])).toEqual({ showHelp: true });

    const parsed = parseCliArgs([
      '--dry-run',
      '--runs=5',
      '--workers=2',
      '--seed=4242',
      '--runner=jest',
      '-t=computes',
      'tests/setup-checks.test.js'
    ]);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.runs).toBe(5);
    expect(parsed.workers).toBe(2);
    expect(parsed.seed).toBe('4242');
    expect(parsed.runner).toBe('jest');
    expect(parsed.testNamePattern).toBe('computes');
    expect(parsed.files).toEqual(['tests/setup-checks.test.js']);

    expect(() => parseCliArgs(['--runs'])).toThrow('MISSING_OPTION_VALUE');
    expect(() => parseCliArgs(['--seed'])).toThrow('MISSING_OPTION_VALUE');
    expect(() => parseCliArgs(['--root'])).toThrow('MISSING_OPTION_VALUE');
    expect(() => parseCliArgs(['-t'])).toThrow('MISSING_OPTION_VALUE');
  });

  test('rejects directories like "." or "tests/"', () => {
    expect(() => validateOptions({
      root,
      files: ['.'],
      runs: 3,
      workers: 1
    })).toThrow('DIRECTORY_TARGET_REJECTED');

    expect(() => validateOptions({
      root,
      files: ['tests/'],
      runs: 3,
      workers: 1
    })).toThrow('DIRECTORY_TARGET_REJECTED');
  });

  test('rejects filenames with leading "-" or NUL bytes', () => {
    expect(() => validateOptions({
      root,
      files: ['-tests/setup-checks.test.js'],
      runs: 3,
      workers: 1
    })).toThrow('INVALID_FILE_NAME');

    expect(() => validateOptions({
      root,
      files: ['tests/\0setup-checks.test.js'],
      runs: 3,
      workers: 1
    })).toThrow('INVALID_FILE_NAME');
  });

  test('rejects mixed runner files in single invocation', () => {
    expect(() => validateOptions({
      root,
      files: [validJestFile, validVitestFile],
      runs: 3,
      workers: 1
    })).toThrow('MISMATCHED_RUNNER_REJECTED');
  });

  test('dry-run shows exact argv for Jest with --runTestsByPath', () => {
    const result = detectFlakyTests({
      root,
      files: [validJestFile],
      runs: 2,
      seed: 500,
      workers: 1,
      dryRun: true
    });
    expect(result.dryRun).toBe(true);
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].args).toEqual(expect.arrayContaining([
      '--no-install',
      'jest',
      '--coverage=false',
      '--runTestsByPath',
      '--runInBand',
      '--randomize',
      '--seed=500',
      '--json',
      validJestFile
    ]));
  });

  test('dry-run shows exact argv for Vitest with shuffle seed', () => {
    const result = detectFlakyTests({
      root,
      files: [validVitestFile],
      runs: 1,
      seed: 777,
      dryRun: true
    });
    expect(result.dryRun).toBe(true);
    expect(result.commands[0].args).toEqual(expect.arrayContaining([
      '--sequence.shuffle=true',
      '--sequence.seed=777'
    ]));
  });

  test('dry-run shows exact argv for Playwright with family config and repeat-each', () => {
    const result = detectFlakyTests({
      root,
      files: [validPlaywrightSmokeFile],
      runs: 4,
      workers: 2,
      dryRun: true
    });
    expect(result.dryRun).toBe(true);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].args).toEqual(expect.arrayContaining([
      '--config=playwright.smoke.config.js',
      '--repeat-each=4',
      '--workers=2',
      '--reporter=json'
    ]));
  });

  test('dry-run shows exact argv for Pytest separate process runs', () => {
    const result = detectFlakyTests({
      root,
      files: [validPytestFile],
      runs: 3,
      dryRun: true
    });
    expect(result.dryRun).toBe(true);
    expect(result.commands).toHaveLength(3);
    expect(result.commands[0].cmd).toBe('python3');
    expect(result.commands[0].args).toEqual(['-m', 'pytest', validPytestFile]);
  });

  test('SIGTERM / spawn error returns nonzero INFRA_FAILURE, never pass or flaky', () => {
    const result = detectFlakyTests({
      root,
      files: [validJestFile],
      runs: 1,
      seed: 123,
      silent: true,
      spawnImpl: () => ({ status: null, signal: 'SIGTERM' })
    });

    expect(result.finalExitCode).toBe(1);
    expect(result.verdict).toBe('INFRA_FAILURE');
    expect(result.attempts[0].status).toBe('infra_failure');
    expect(result.attempts[0].signal).toBe('SIGTERM');
  });

  test('missing or invalid report results in INFRA_FAILURE and non-zero exit', () => {
    const result = detectFlakyTests({
      root,
      files: [validJestFile],
      runs: 1,
      seed: 123,
      silent: true,
      spawnImpl: () => ({ status: 0, signal: null }) // Zero exit, but no report file created
    });

    expect(result.finalExitCode).toBe(1);
    expect(result.verdict).toBe('INFRA_FAILURE');
    expect(result.attempts[0].status).toBe('infra_failure');
  });

  test('mixed test report: passing test is not blamed when neighbor fails', () => {
    const fakeReport = {
      numTotalTests: 2,
      testResults: [
        {
          name: validJestFile,
          assertionResults: [
            { fullName: 'suite test A passing', status: 'passed', duration: 10 },
            { fullName: 'suite test B failing', status: 'failed', duration: 12 }
          ]
        }
      ]
    };

    let reportedPath = null;
    const fakeSpawn = (cmd, args) => {
      // Find output file in args
      const outArg = args.find(a => a.startsWith('--outputFile='));
      if (outArg) {
        reportedPath = outArg.slice('--outputFile='.length);
        fs.mkdirSync(path.dirname(reportedPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(reportedPath, JSON.stringify(fakeReport));
      }
      return { status: 1, signal: null };
    };

    const result = detectFlakyTests({
      root,
      files: [validJestFile],
      runs: 1,
      seed: 123,
      silent: true,
      spawnImpl: fakeSpawn
    });

    expect(result.finalExitCode).toBe(1);
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0].status).toBe('failed');
  });

  test('parseTestReport extracts individual test IDs and durations for Jest/Vitest', () => {
    const tempReport = path.join(os.tmpdir(), `test-report-${Date.now()}.json`);
    fs.writeFileSync(tempReport, JSON.stringify({
      numTotalTests: 2,
      testResults: [
        {
          name: 'tests/example.test.js',
          assertionResults: [
            { fullName: 'example add', status: 'passed', duration: 5.2 },
            { fullName: 'example sub', status: 'failed', duration: 3.1 }
          ]
        }
      ]
    }));

    try {
      const res = parseTestReport(tempReport, 'jest', ['tests/example.test.js']);
      expect(res.error).toBeNull();
      expect(res.testCases).toEqual([
        { testId: 'tests/example.test.js::example add', status: 'passed', durationMs: 5 },
        { testId: 'tests/example.test.js::example sub', status: 'failed', durationMs: 3 }
      ]);
    } finally {
      try { fs.unlinkSync(tempReport); } catch (_) {}
    }
  });

  test('parseTestReport flags zero tests executed as failure', () => {
    const tempReport = path.join(os.tmpdir(), `test-report-zero-${Date.now()}.json`);
    fs.writeFileSync(tempReport, JSON.stringify({
      numTotalTests: 0,
      testResults: []
    }));

    try {
      const res = parseTestReport(tempReport, 'jest', ['tests/example.test.js']);
      expect(res.error).toBe('ZERO_TESTS_EXECUTED');
    } finally {
      try { fs.unlinkSync(tempReport); } catch (_) {}
    }
  });

  test('fingerprints include git head, tracked source status and runner config', () => {
    const fps = computeFingerprints(root, [validJestFile], 'jest', { seed: 100, workers: 1 });
    expect(fps.candidateFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(fps.runnerFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(fps.environmentFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(fps.seed).toBe('100');
    expect(fps.incompleteIdentity).toBe(false);
  });
});
